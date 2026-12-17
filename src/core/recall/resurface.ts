/**
 * Opt-in resurfacing: choosing which saved items to bring back to the reader,
 * when, without ever leaking item text into a push notification.
 *
 * Determinism contract: selection depends only on
 * `(candidates, prefs, history, now, utcOffsetMinutes, slotId, seed, limit)`.
 * The per-item random draw is a pure hash of `(seed, slotId, itemId)`, never
 * a sequential PRNG stream, so the result is identical for any permutation
 * of the candidate or history inputs, and a retry of the same slot with the
 * same inputs returns the same items (slot-level idempotency). Once the
 * caller records the selection in history, the cooldown excludes those items
 * from the same slot — which is why {@link isResurfaceSlotDue} exists: run a
 * slot once, keyed by its slot id.
 *
 * Selection algorithm (Efraimidis–Spirakis weighted sampling without
 * replacement): each eligible item gets weight
 * `w = (unseen ? 2 : 1) · (1 + min(ageDays, 365)/365)` ∈ [1, 4] and key
 * `u^(1/w)` for a deterministic `u ∈ (0, 1)`. The largest keys win. Older
 * and never-seen items are therefore preferred, but the weight ratio is
 * capped at 4×, so a brand-new item always retains a substantial chance of
 * selection and cannot be deterministically starved by an old backlog.
 *
 * All time arithmetic is civil-time arithmetic on an injected UTC offset
 * (see `CivilDateTime`): slot due-ness compares civil date/times, never
 * epoch differences, so DST transitions — which only change the caller's
 * offset — cannot shift a slot.
 */

import { dedupeRecallItems, isVisibleRecallItem } from './rank';
import type { CivilDate, CivilDateTime, RecallItem } from './types';

/** Cadence at which resurface slots occur, in civil time. */
export type ResurfaceCadence = 'daily' | 'weekly';

/**
 * Reader-controlled resurfacing settings. Every field except `enabled` and
 * `cadence` may be omitted and takes the {@link RESURFACE_CONFIG} default.
 */
export interface ResurfacePreferences {
  enabled: boolean;
  cadence: ResurfaceCadence;
  /** Minutes since civil midnight at which the slot fires. Default 09:00 (540). */
  slotTimeMinutes?: number;
  /** Weekly slots only: 0 = Sunday … 6 = Saturday. Default Monday (1). */
  weekday?: number;
  /**
   * Daily quiet window in minutes since civil midnight, `[start, end)`.
   * May wrap midnight (`start > end`, e.g. 22:00 → 07:00). `start === end`
   * means no quiet hours. A slot falling in quiet hours is deferred: it
   * becomes due at the first non-quiet check after its time.
   */
  quietHours?: { startMinute: number; endMinute: number } | null;
  /** Include companion-generated items. Default false. */
  includeCompanion?: boolean;
  /** Minimum age of `lastSeenAt` before an item may resurface again. Default 7 days. */
  cooldownMs?: number;
}

/** One item's resurface history. All timestamps are epoch milliseconds. */
export interface ResurfaceHistoryEntry {
  itemId: string;
  lastSeenAt?: number;
  /** Set once the reader dismisses this item: permanently excluded (until history is pruned). */
  dismissedAt?: number;
  /** Excluded while `snoozedUntil > now`. */
  snoozedUntil?: number;
  seenCount?: number;
}

/**
 * History in any of the shapes a caller may keep it: an array of entries, a
 * record keyed by item id, or a `Map`. All are normalized identically.
 */
export type ResurfaceHistory =
  | readonly ResurfaceHistoryEntry[]
  | Readonly<Record<string, ResurfaceHistoryEntry>>
  | ReadonlyMap<string, ResurfaceHistoryEntry>;

/** Proof that a slot already ran: the slot id plus when it ran (epoch ms). */
export interface ResurfaceRunRecord {
  slotId: string;
  runAtMs: number;
}

/** `lastRun` accepted by {@link isResurfaceSlotDue}: a run record, a bare epoch-ms run time, or never. */
export type ResurfaceLastRun = ResurfaceRunRecord | number | null;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The single source of truth for resurface defaults and selection weights. */
export const RESURFACE_CONFIG = Object.freeze({
  version: 1,
  defaultLimit: 3,
  /** 7 days: a seen item rests a week before it can be picked again. */
  defaultCooldownMs: 7 * DAY_MS,
  defaultSlotTimeMinutes: 9 * 60,
  defaultWeekday: 1, // Monday
  unseenWeight: 2,
  seenWeight: 1,
  /** Age bonus saturates at one year, capping the old/new weight ratio at 4×. */
  maxAgeBonusDays: 365,
  /** History pruning bounds (see `pruneHistory`). */
  maxHistoryEntries: 5000,
  maxHistoryAgeMs: 180 * DAY_MS,
});

export interface ResolvedResurfacePreferences {
  enabled: boolean;
  cadence: ResurfaceCadence;
  slotTimeMinutes: number;
  weekday: number;
  quietHours: { startMinute: number; endMinute: number } | null;
  includeCompanion: boolean;
  cooldownMs: number;
}

function sanitizeMinuteOfDay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1439, Math.floor(value)));
}

function sanitizeWeekday(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const weekday = Math.floor(value);
  return weekday >= 0 && weekday <= 6 ? weekday : fallback;
}

function sanitizeCooldown(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : RESURFACE_CONFIG.defaultCooldownMs;
}

/** Normalize caller preferences against {@link RESURFACE_CONFIG}. Pure and total. */
export function resolveResurfacePreferences(
  prefs: ResurfacePreferences,
): ResolvedResurfacePreferences {
  let quietHours: ResolvedResurfacePreferences['quietHours'] = null;
  if (prefs.quietHours) {
    const start = sanitizeMinuteOfDay(prefs.quietHours.startMinute, -1);
    const end = sanitizeMinuteOfDay(prefs.quietHours.endMinute, -1);
    // Any unusable bound, or an empty window, means "no quiet hours".
    if (start >= 0 && end >= 0 && start !== end) {
      quietHours = { startMinute: start, endMinute: end };
    }
  }
  return {
    enabled: prefs.enabled === true,
    cadence: prefs.cadence === 'weekly' ? 'weekly' : 'daily',
    slotTimeMinutes: sanitizeMinuteOfDay(
      prefs.slotTimeMinutes,
      RESURFACE_CONFIG.defaultSlotTimeMinutes,
    ),
    weekday: sanitizeWeekday(prefs.weekday, RESURFACE_CONFIG.defaultWeekday),
    quietHours,
    includeCompanion: prefs.includeCompanion === true,
    cooldownMs: sanitizeCooldown(prefs.cooldownMs),
  };
}

// ---------------------------------------------------------------------------
// Civil-time helpers (Howard Hinnant's days-from-civil algorithms; pure
// integer arithmetic, no `Date` timezone behaviour involved).
// ---------------------------------------------------------------------------

/** Days since 1970-01-01 for a civil date. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400; // [0, 399]
  const mp = month > 2 ? month - 3 : month + 9; // Mar=0 … Feb=11
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** Civil date for a day number since 1970-01-01 (inverse of `daysFromCivil`). */
export function civilDateFromDays(days: number): CivilDate {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097; // [0, 146096]
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153); // Mar=0 … Feb=11
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

/** Weekday (0 = Sunday) for a day number since the epoch. 1970-01-01 was a Thursday. */
export function weekdayFromDays(days: number): number {
  return (((days + 4) % 7) + 7) % 7;
}

/** Weekday (0 = Sunday) derived purely from a civil date's year/month/day. */
export function weekdayForCivilDate(date: CivilDate): number {
  return weekdayFromDays(daysFromCivil(date.year, date.month, date.day));
}

/**
 * Copy a civil time with `weekday` re-derived from its date. Hand-built
 * civil times may carry an inconsistent weekday; slot/quiet logic always
 * uses the derived value (in practice these helpers only consume
 * date + time-of-day fields, so a stale weekday can never shift a slot).
 */
export function normalizeCivilDateTime(civil: CivilDateTime): CivilDateTime {
  return { ...civil, weekday: weekdayForCivilDate(civil) };
}

/**
 * Split an epoch instant into civil fields at `utcOffsetMinutes` (minutes
 * east of UTC). Host-timezone independent; DST is the caller's offset.
 */
export function civilFromEpochMs(epochMs: number, utcOffsetMinutes = 0): CivilDateTime {
  const shifted = epochMs + utcOffsetMinutes * 60_000;
  const days = Math.floor(shifted / DAY_MS);
  const msOfDay = shifted - days * DAY_MS;
  const date = civilDateFromDays(days);
  return {
    ...date,
    hour: Math.floor(msOfDay / 3_600_000),
    minute: Math.floor((msOfDay % 3_600_000) / 60_000),
    second: Math.floor((msOfDay % 60_000) / 1000),
    weekday: weekdayForCivilDate(date),
  };
}

/**
 * Epoch instant for a civil time at `utcOffsetMinutes`. For a civil time
 * inside a DST gap/fold the result is whatever the supplied offset implies;
 * resolving real-world gap times is the caller's job — slot logic compares
 * civil fields, so it never depends on this mapping.
 */
export function epochMsFromCivil(civil: {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
}, utcOffsetMinutes = 0): number {
  const days = daysFromCivil(civil.year, civil.month, civil.day);
  const msOfDay =
    ((civil.hour ?? 0) * 3600 + (civil.minute ?? 0) * 60 + (civil.second ?? 0)) * 1000;
  return days * DAY_MS + msOfDay - utcOffsetMinutes * 60_000;
}

/** Add (or subtract) whole civil days to a date — calendar arithmetic, DST-proof. */
export function addCivilDays(date: CivilDate, days: number): CivilDate {
  return civilDateFromDays(daysFromCivil(date.year, date.month, date.day) + days);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `YYYY-MM-DD` for a civil date. */
export function formatCivilDateKey(date: CivilDate): string {
  return `${String(date.year).padStart(4, '0')}-${pad2(date.month)}-${pad2(date.day)}`;
}

/**
 * The identity of one scheduled slot: `"<cadence>:<YYYY-MM-DD>T<HH:mm>"` in
 * civil time. The date implies the weekday, so weekly slots need no extra
 * field. Slot ids are safe to persist and compare; they contain no item data.
 */
export function slotIdForCivil(
  date: CivilDate,
  slotTimeMinutes: number,
  cadence: ResurfaceCadence,
): string {
  const minutes = sanitizeMinuteOfDay(slotTimeMinutes, RESURFACE_CONFIG.defaultSlotTimeMinutes);
  return `${cadence}:${formatCivilDateKey(date)}T${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

function civilDateOf(civil: CivilDateTime): CivilDate {
  return { year: civil.year, month: civil.month, day: civil.day };
}

function msSinceCivilMidnight(civil: CivilDateTime): number {
  return ((civil.hour * 60 + civil.minute) * 60 + civil.second) * 1000;
}

interface SlotCivil {
  date: CivilDate;
  slotId: string;
}

function mostRecentSlot(civil: CivilDateTime, prefs: ResolvedResurfacePreferences): SlotCivil {
  const slotMs = prefs.slotTimeMinutes * 60_000;
  const nowMs = msSinceCivilMidnight(civil);
  let date: CivilDate;
  if (prefs.cadence === 'daily') {
    date = nowMs >= slotMs ? civilDateOf(civil) : addCivilDays(civilDateOf(civil), -1);
  } else {
    const daysBack = (civil.weekday - prefs.weekday + 7) % 7;
    date = addCivilDays(civilDateOf(civil), -daysBack);
    if (daysBack === 0 && nowMs < slotMs) date = addCivilDays(date, -7);
  }
  return { date, slotId: slotIdForCivil(date, prefs.slotTimeMinutes, prefs.cadence) };
}

function upcomingSlot(civil: CivilDateTime, prefs: ResolvedResurfacePreferences): SlotCivil {
  const slotMs = prefs.slotTimeMinutes * 60_000;
  const nowMs = msSinceCivilMidnight(civil);
  let date: CivilDate;
  if (prefs.cadence === 'daily') {
    date = nowMs < slotMs ? civilDateOf(civil) : addCivilDays(civilDateOf(civil), 1);
  } else {
    const daysUntil = (prefs.weekday - civil.weekday + 7) % 7;
    date = addCivilDays(civilDateOf(civil), daysUntil);
    if (daysUntil === 0 && nowMs >= slotMs) date = addCivilDays(date, 7);
  }
  return { date, slotId: slotIdForCivil(date, prefs.slotTimeMinutes, prefs.cadence) };
}

/**
 * Slot helpers mint ids, so a non-finite instant is a programming error:
 * it throws `RangeError` rather than producing a `"NaN-NaN-NaN"` slot id
 * that would silently corrupt run bookkeeping. (The boolean helpers
 * `isResurfaceSlotDue`/`isWithinQuietHours` instead return `false`.)
 */
function assertFiniteSlotInstant(nowMs: number, utcOffsetMinutes: number): void {
  if (!Number.isFinite(nowMs) || !Number.isFinite(utcOffsetMinutes)) {
    throw new RangeError(
      `recall slot time requires finite nowMs and utcOffsetMinutes; got nowMs=${nowMs} utcOffsetMinutes=${utcOffsetMinutes}`,
    );
  }
}

/**
 * Slot id of the most recent scheduled slot at or before `now` — the slot a
 * run "belongs to" for idempotency keying. Independent of host timezone.
 *
 * @throws RangeError when `nowMs` or `utcOffsetMinutes` is non-finite.
 */
export function currentSlotId(
  nowMs: number,
  prefs: ResurfacePreferences,
  utcOffsetMinutes = 0,
): string {
  assertFiniteSlotInstant(nowMs, utcOffsetMinutes);
  return mostRecentSlot(civilFromEpochMs(nowMs, utcOffsetMinutes), resolveResurfacePreferences(prefs))
    .slotId;
}

/**
 * Slot id of the first scheduled slot strictly after `now`. At the exact
 * slot instant this is the following slot (the current one is already due).
 *
 * @throws RangeError when `nowMs` or `utcOffsetMinutes` is non-finite.
 */
export function nextSlotId(
  nowMs: number,
  prefs: ResurfacePreferences,
  utcOffsetMinutes = 0,
): string {
  assertFiniteSlotInstant(nowMs, utcOffsetMinutes);
  return upcomingSlot(civilFromEpochMs(nowMs, utcOffsetMinutes), resolveResurfacePreferences(prefs))
    .slotId;
}

/**
 * Whether `now` (civil time at `utcOffsetMinutes`) is inside the reader's
 * quiet window. `now` may be an epoch instant or a precomputed civil time.
 * Windows are minute-granular, `[start, end)`, and may wrap midnight.
 */
export function isWithinQuietHours(
  now: number | CivilDateTime,
  prefs: ResurfacePreferences,
  utcOffsetMinutes = 0,
): boolean {
  if (typeof now === 'number' && (!Number.isFinite(now) || !Number.isFinite(utcOffsetMinutes))) {
    return false;
  }
  const resolved = resolveResurfacePreferences(prefs);
  if (!resolved.quietHours) return false;
  // Hand-built civil times get their weekday re-derived from the date; a
  // supplied-but-wrong weekday is ignored rather than trusted.
  const civil = typeof now === 'number' ? civilFromEpochMs(now, utcOffsetMinutes) : normalizeCivilDateTime(now);
  if (!Number.isFinite(civil.hour) || !Number.isFinite(civil.minute)) return false;
  const minute = civil.hour * 60 + civil.minute;
  const { startMinute, endMinute } = resolved.quietHours;
  return startMinute < endMinute
    ? minute >= startMinute && minute < endMinute
    : minute >= startMinute || minute < endMinute;
}

/**
 * Whether the current slot should run now: resurfacing is enabled, the most
 * recent scheduled slot has not already been run, and `now` is outside quiet
 * hours. A slot whose time fell in quiet hours stays due until the first
 * non-quiet check (deferred, not skipped); a slot missed while the app was
 * closed is due on next launch (catch-up). All comparisons are civil, so
 * DST transitions cannot make a slot fire twice or never.
 *
 * `lastRun` as a run record is the robust form (its slot id was minted in
 * civil time and is offset-independent). A bare epoch-ms `lastRun` is
 * re-derived at the *current* offset, which can be off by the DST shift for
 * runs before a transition — prefer the record form across DST boundaries.
 *
 * A non-finite `nowMs`/`utcOffsetMinutes` is never due (`false`), matching
 * `isWithinQuietHours`; only the slot-id minting helpers throw.
 */
export function isResurfaceSlotDue(
  prefs: ResurfacePreferences,
  lastRun: ResurfaceLastRun,
  nowMs: number,
  utcOffsetMinutes = 0,
  ): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(utcOffsetMinutes)) return false;
  const resolved = resolveResurfacePreferences(prefs);
  if (!resolved.enabled) return false;
  if (isWithinQuietHours(nowMs, prefs, utcOffsetMinutes)) return false;
  const nowCivil = civilFromEpochMs(nowMs, utcOffsetMinutes);
  const current = mostRecentSlot(nowCivil, resolved).slotId;
  if (lastRun === null) return true;
  if (typeof lastRun === 'number') {
    if (!Number.isFinite(lastRun) || lastRun > nowMs) return false;
    return mostRecentSlot(civilFromEpochMs(lastRun, utcOffsetMinutes), resolved).slotId !== current;
  }
  if (!Number.isFinite(lastRun.runAtMs) || lastRun.runAtMs > nowMs) return false;
  return lastRun.slotId !== current;
}

// ---------------------------------------------------------------------------
// Seeded PRNG and selection
// ---------------------------------------------------------------------------

/**
 * mulberry32: a tiny deterministic PRNG returning doubles in `[0, 1)`. The
 * domain layer's only randomness source; `Math.random` is never used.
 */
export function createMulberry32(seed: number): () => number {
  let state = Math.floor(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 32-bit FNV-1a hash with a murmur-style finalizer, for seed derivation. */
export function hashStringToUint32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  return hash >>> 0;
}

/**
 * The deterministic per-item draw in `(0, 1)`: a pure hash of
 * `(seed, slotId, itemId)`. Because it is not a sequential stream, selection
 * is independent of candidate ordering, and the same slot always draws the
 * same numbers (idempotent retries).
 */
export function resurfaceItemRandom(seed: number, slotId: string, itemId: string): number {
  const hash = hashStringToUint32(`${Math.floor(seed) >>> 0}:${slotId}:${itemId}`);
  // Map into (0, 1) open at 0 so `u^(1/w)` is well defined.
  return (hash + 1) / 4294967297;
}

/**
 * Selection weight for an eligible item: unseen items weigh double, and age
 * adds up to a further 2× over one year (see module doc). Total range [1, 4].
 */
export function computeResurfaceWeight(
  item: RecallItem,
  historyEntry: ResurfaceHistoryEntry | undefined,
  nowMs: number,
): number {
  const base =
    historyEntry?.lastSeenAt === undefined
      ? RESURFACE_CONFIG.unseenWeight
      : RESURFACE_CONFIG.seenWeight;
  const ageDays = Math.max(0, (nowMs - item.createdAt) / DAY_MS);
  const cappedAge = Math.min(ageDays, RESURFACE_CONFIG.maxAgeBonusDays);
  return base * (1 + cappedAge / RESURFACE_CONFIG.maxAgeBonusDays);
}

function finiteField(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function maxDefinedField(a: number | undefined, b: number | undefined): number | undefined {
  const x = finiteField(a);
  const y = finiteField(b);
  if (x === undefined) return y;
  if (y === undefined) return x;
  return Math.max(x, y);
}

function minDefinedField(a: number | undefined, b: number | undefined): number | undefined {
  const x = finiteField(a);
  const y = finiteField(b);
  if (x === undefined) return y;
  if (y === undefined) return x;
  return Math.min(x, y);
}

/**
 * Canonically merge two history entries for the same item (order-free and
 * idempotent): `dismissedAt` is the earliest finite dismissal if any,
 * `lastSeenAt`/`snoozedUntil`/`seenCount` are the maxima of their finite
 * values, and non-finite fields are dropped. A dismissal in *any* copy
 * therefore suppresses the item regardless of input order — selection and
 * pruning only ever see merged entries.
 */
export function mergeResurfaceHistoryEntry(
  existing: ResurfaceHistoryEntry,
  incoming: ResurfaceHistoryEntry,
): ResurfaceHistoryEntry {
  const merged: ResurfaceHistoryEntry = { itemId: existing.itemId };
  const lastSeenAt = maxDefinedField(existing.lastSeenAt, incoming.lastSeenAt);
  if (lastSeenAt !== undefined) merged.lastSeenAt = lastSeenAt;
  const dismissedAt = minDefinedField(existing.dismissedAt, incoming.dismissedAt);
  if (dismissedAt !== undefined) merged.dismissedAt = dismissedAt;
  const snoozedUntil = maxDefinedField(existing.snoozedUntil, incoming.snoozedUntil);
  if (snoozedUntil !== undefined) merged.snoozedUntil = snoozedUntil;
  const seenCount = maxDefinedField(existing.seenCount, incoming.seenCount);
  if (seenCount !== undefined) merged.seenCount = seenCount;
  return merged;
}

/**
 * Normalize any supported history shape into an id-keyed map. Duplicate
 * entries for one item are merged with `mergeResurfaceHistoryEntry`, so the
 * result is identical for any input permutation.
 */
export function normalizeResurfaceHistory(
  history: ResurfaceHistory | undefined,
): Map<string, ResurfaceHistoryEntry> {
  const map = new Map<string, ResurfaceHistoryEntry>();
  if (!history) return map;
  const add = (entry: ResurfaceHistoryEntry) => {
    if (entry && typeof entry.itemId === 'string' && entry.itemId !== '') {
      const current = map.get(entry.itemId);
      map.set(
        entry.itemId,
        current
          ? mergeResurfaceHistoryEntry(current, entry)
          : mergeResurfaceHistoryEntry({ itemId: entry.itemId }, entry),
      );
    }
  };
  if (Array.isArray(history)) {
    for (const entry of history) add(entry);
  } else if (history instanceof Map) {
    for (const entry of history.values()) add(entry);
  } else {
    for (const entry of Object.values(history)) add(entry);
  }
  return map;
}

export interface ResurfaceEligibilityOptions {
  /** Epoch ms "now", injected by the caller. */
  now: number;
  prefs: ResolvedResurfacePreferences;
  /** Normalized history, or any supported shape (normalized internally). */
  history?: ResurfaceHistory;
  /**
   * When supplied, items carrying a different `ownerId` are not the reader's
   * own and are ineligible. Items without an `ownerId` count as own.
   */
  currentUserId?: string;
}

function historyAllowsResurface(
  entry: ResurfaceHistoryEntry | undefined,
  nowMs: number,
  cooldownMs: number,
): boolean {
  if (!entry) return true;
  if (entry.dismissedAt !== undefined) return false;
  if (entry.snoozedUntil !== undefined && entry.snoozedUntil > nowMs) return false;
  if (entry.lastSeenAt !== undefined && nowMs - entry.lastSeenAt < cooldownMs) return false;
  return true;
}

/**
 * Eligibility for resurfacing (selection-independent part): the reader's own
 * visible item — not deleted/tombstoned/hidden, non-blank, companion only
 * when opted in, owned by `currentUserId` when both ids are known — and not
 * dismissed, snoozed, or inside its post-seen cooldown.
 */
export function isResurfaceEligible(
  item: RecallItem,
  options: ResurfaceEligibilityOptions,
): boolean {
  if (!isVisibleRecallItem(item)) return false;
  if (item.text.trim() === '') return false;
  if (item.companion && !options.prefs.includeCompanion) return false;
  if (
    options.currentUserId !== undefined &&
    item.ownerId !== undefined &&
    item.ownerId !== options.currentUserId
  ) {
    return false;
  }
  const history = normalizeResurfaceHistory(options.history);
  return historyAllowsResurface(history.get(item.id), options.now, options.prefs.cooldownMs);
}

export interface SelectResurfaceOptions {
  prefs: ResurfacePreferences;
  history?: ResurfaceHistory;
  /** Epoch ms "now", injected by the caller. */
  now: number;
  /**
   * Identity of the slot being filled (see `currentSlotId`). Same slot +
   * same seed + same pool ⇒ same selection, which is what makes retries
   * idempotent; a new slot rotates the draws.
   */
  slotId: string;
  /** Caller seed (e.g. a per-install secret). Default 0; mixed with `slotId`. */
  seed?: number;
  /** Maximum items to return. Default `RESURFACE_CONFIG.defaultLimit`. */
  limit?: number;
  /** See `ResurfaceEligibilityOptions.currentUserId`. */
  currentUserId?: string;
}

function sanitizeSelectLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return RESURFACE_CONFIG.defaultLimit;
  return Math.max(0, Math.floor(limit));
}

/**
 * Choose up to `limit` items to resurface for this slot. Returns full items
 * in selection order (best key first). Disabled preferences, an empty
 * eligible pool, or `limit <= 0` all yield `[]`.
 */
export function selectResurfaceItems(
  candidates: readonly RecallItem[],
  options: SelectResurfaceOptions,
): RecallItem[] {
  const prefs = resolveResurfacePreferences(options.prefs);
  if (!prefs.enabled) return [];
  const limit = sanitizeSelectLimit(options.limit);
  if (limit === 0) return [];
  const seed = options.seed !== undefined && Number.isFinite(options.seed) ? options.seed : 0;
  const history = normalizeResurfaceHistory(options.history);

  const eligible = dedupeRecallItems(candidates).filter((item) => {
    if (!isVisibleRecallItem(item)) return false;
    if (item.text.trim() === '') return false;
    if (item.companion && !prefs.includeCompanion) return false;
    if (
      options.currentUserId !== undefined &&
      item.ownerId !== undefined &&
      item.ownerId !== options.currentUserId
    ) {
      return false;
    }
    return historyAllowsResurface(history.get(item.id), options.now, prefs.cooldownMs);
  });
  if (eligible.length === 0) return [];

  const scored = eligible.map((item) => {
    const weight = computeResurfaceWeight(item, history.get(item.id), options.now);
    const u = resurfaceItemRandom(seed, options.slotId, item.id);
    return { item, key: Math.pow(u, 1 / weight) };
  });
  scored.sort((a, b) => {
    if (a.key !== b.key) return b.key - a.key;
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });
  return scored.slice(0, limit).map((entry) => entry.item);
}

// ---------------------------------------------------------------------------
// History pruning and push payload
// ---------------------------------------------------------------------------

export interface PruneHistoryOptions {
  /** Epoch ms "now", injected by the caller. */
  now: number;
  /** Maximum entries kept. Default `RESURFACE_CONFIG.maxHistoryEntries`. */
  maxEntries?: number;
  /** Drop entries whose newest activity is older than this. Default 180 days. */
  maxAgeMs?: number;
}

function historyActivityMs(entry: ResurfaceHistoryEntry): number {
  return Math.max(entry.lastSeenAt ?? -Infinity, entry.dismissedAt ?? -Infinity, entry.snoozedUntil ?? -Infinity);
}

function pruneEntries(
  entries: ResurfaceHistoryEntry[],
  options: PruneHistoryOptions,
): ResurfaceHistoryEntry[] {
  const now = Number.isFinite(options.now) ? options.now : 0;
  const maxAgeMs =
    options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs)
      ? Math.max(0, options.maxAgeMs)
      : RESURFACE_CONFIG.maxHistoryAgeMs;
  const maxEntries =
    options.maxEntries !== undefined && Number.isFinite(options.maxEntries)
      ? Math.max(0, Math.floor(options.maxEntries))
      : RESURFACE_CONFIG.maxHistoryEntries;
  const cutoff = now - maxAgeMs;
  // Dedupe by id keeping the greatest activity (then first-seen fields), so
  // pruning is deterministic for any input order.
  const byId = new Map<string, ResurfaceHistoryEntry>();
  for (const entry of entries) {
    if (!entry || typeof entry.itemId !== 'string' || entry.itemId === '') continue;
    const current = byId.get(entry.itemId);
    if (!current || historyActivityMs(entry) > historyActivityMs(current)) {
      byId.set(entry.itemId, { ...entry });
    }
  }
  const kept = Array.from(byId.values()).filter((entry) => historyActivityMs(entry) >= cutoff);
  kept.sort((a, b) => {
    const byActivity = historyActivityMs(b) - historyActivityMs(a);
    if (byActivity !== 0) return byActivity;
    return a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;
  });
  return kept.slice(0, maxEntries).sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
}

/**
 * Bound history growth deterministically: drop entries idle longer than
 * `maxAgeMs` (pruning a long-dismissed entry means that item may resurface
 * again — the caller's explicit trade-off for bounded storage), then keep at
 * most `maxEntries` by most-recent activity. Output shape matches input
 * shape (array → sorted array, record → record with sorted keys, `Map` →
 * `Map`). Pure: the input is not mutated.
 */
export function pruneHistory(
  history: readonly ResurfaceHistoryEntry[],
  options: PruneHistoryOptions,
): ResurfaceHistoryEntry[];
export function pruneHistory(
  history: Readonly<Record<string, ResurfaceHistoryEntry>>,
  options: PruneHistoryOptions,
): Record<string, ResurfaceHistoryEntry>;
export function pruneHistory(
  history: ReadonlyMap<string, ResurfaceHistoryEntry>,
  options: PruneHistoryOptions,
): Map<string, ResurfaceHistoryEntry>;
export function pruneHistory(
  history: ResurfaceHistory,
  options: PruneHistoryOptions,
): ResurfaceHistoryEntry[] | Record<string, ResurfaceHistoryEntry> | Map<string, ResurfaceHistoryEntry> {
  const normalized = Array.from(normalizeResurfaceHistory(history).values());
  const pruned = pruneEntries(normalized, options);
  if (Array.isArray(history)) return pruned;
  if (history instanceof Map) return new Map(pruned.map((entry) => [entry.itemId, entry]));
  // Null-prototype so hostile itemIds ("__proto__" etc.) survive as keys.
  const record = Object.create(null) as Record<string, ResurfaceHistoryEntry>;
  for (const entry of pruned) record[entry.itemId] = entry;
  return record;
}

/**
 * The only text a resurface push may carry. Deliberately generic and static:
 * no item text, book titles, slot ids, or item ids — item content is fetched
 * locally after the reader opens the app, never pushed. A fresh object is
 * returned on every call so callers cannot mutate the shared constant.
 */
export const RESURFACE_PUSH_PAYLOAD = Object.freeze({
  title: 'A moment from your reading',
  body: 'Revisit a highlight or note you saved earlier. Open Marge to see what resurfaced.',
  tag: 'marge-resurface',
  data: Object.freeze({ type: 'resurface' }),
});

export interface ResurfacePushPayload {
  title: string;
  body: string;
  tag: string;
  data: { type: 'resurface' };
}

/** Build the generic resurface push payload (see {@link RESURFACE_PUSH_PAYLOAD}). */
export function buildResurfacePushPayload(): ResurfacePushPayload {
  return {
    title: RESURFACE_PUSH_PAYLOAD.title,
    body: RESURFACE_PUSH_PAYLOAD.body,
    tag: RESURFACE_PUSH_PAYLOAD.tag,
    data: { type: 'resurface' },
  };
}