/** What this device remembers about its circles, so the server need not be asked again. */
import {
  circleAuthorId,
  clearSavedGroupForDoc,
  fetchCircleNews,
  getOwnUserIds,
  type GroupMeta,
  type Roster,
  savedGroupIds,
} from '../workers/syncClient';

const VISIT_PREFIX = 'marge:circle-visit:';
const KEPT_PREFIX = 'marge:kept-circles:';

/** Even a circle with no news is asked in full this often: names, places and archiving make none. */
export const FULL_VISIT_MS = 24 * 3_600_000;

/** A circle as of the last full sync that left nothing behind. */
export interface CircleVisit {
  /** When that sync was. Zero when there has been none. */
  at: number;
  /** The circle's news marker just before it. */
  marker: string | null;
  /** The device's sync cursor just after it, so that erased notes are fetched again. */
  cursor: number;
  /** Which reader, name and colour the circle was told. */
  who: string;
  /** The last place sent, and when one was last sent by itself. */
  place: { block: number; aloneAt: number } | null;
  roster: Roster;
  meta: GroupMeta | null;
}

const NEVER: CircleVisit = { at: 0, marker: null, cursor: 0, who: '', place: null, roster: {}, meta: null };

function read<T>(key: string): T | null {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Full or blocked storage: the server is asked again.
  }
}

export function readVisit(groupId: string): CircleVisit {
  const saved = read<Partial<CircleVisit>>(VISIT_PREFIX + groupId);
  return { ...NEVER, ...(saved && typeof saved === 'object' ? saved : {}) };
}

export function rememberVisit(groupId: string, patch: Partial<CircleVisit>): void {
  write(VISIT_PREFIX + groupId, { ...readVisit(groupId), ...patch });
}

export function isRecent(at: number, within: number, now = Date.now()): boolean {
  return now - at >= 0 && now - at < within;
}

/** Someone this reader already shares a book with. */
export interface CircleFriend {
  id: string;
  name: string;
  color: string;
  /** The circle they share, and its book. */
  groupId: string;
  book: string | null;
}

function friendsIn(groupId: string, userId: string): CircleFriend[] {
  const { roster, meta } = readVisit(groupId);
  if (meta?.mode === 'author_beta') return [];
  const own = new Set([userId, circleAuthorId(groupId, userId), ...getOwnUserIds()]);
  return Object.entries(roster)
    .filter(([id]) => !own.has(id))
    .map(([id, { display_name: name, color }]) => ({
      id,
      name,
      color,
      groupId,
      book: meta?.title ?? null,
    }));
}

/** Everyone in this reader's circles, latest circle first, as this device last knew them. */
export function circleFriends(userId: string): CircleFriend[] {
  const seen = new Set<string>();
  return savedGroupIds()
    .sort((a, b) => readVisit(b).at - readVisit(a).at)
    .flatMap((id) => friendsIn(id, userId))
    .filter(({ id }) => !seen.has(id) && !!seen.add(id));
}

/** Keeps what a circle's own screen learned, without the invite, which is never needed later. */
export function rememberMeta(meta: GroupMeta): void {
  rememberVisit(meta.id, { meta: { ...meta, invite_token: null, author_epub_key: null } });
}

/** The people whose last book together was set down, until any newer circle starts. */
export function friendsBetweenBooks(userId: string): { setDownAt: number; friends: CircleFriend[] } | null {
  // By when each began: one is often set down just after the next has started.
  const last = savedGroupIds()
    .flatMap((id) => readVisit(id).meta ?? [])
    .sort((a, b) => b.created_at - a.created_at)[0];
  if (last?.set_down_at == null) return null;
  const friends = friendsIn(last.id, userId);
  return friends.length > 0 ? { setDownAt: last.set_down_at, friends } : null;
}

/** Archived circles whose notes stay in the margin of this book. */
export function keptCircles(ctsHash: string): string[] {
  const kept = read<unknown>(KEPT_PREFIX + ctsHash);
  return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : [];
}

/** Ends syncing with an archived circle. The notes that arrived, and their writers' names, stay. */
export function keepArchivedMargin(ctsHash: string, groupId: string, roster: Roster = {}): void {
  write(KEPT_PREFIX + ctsHash, [...new Set([...keptCircles(ctsHash), groupId])]);
  rememberVisit(groupId, { roster: { ...roster, ...readVisit(groupId).roster } });
  clearSavedGroupForDoc(ctsHash);
}

export function keptRoster(ctsHash: string): Roster {
  return Object.assign({}, ...keptCircles(ctsHash).map((id) => readVisit(id).roster)) as Roster;
}

/** For a book that was erased from this device. */
export function forgetKeptCircles(ctsHash: string): void {
  try {
    window.localStorage.removeItem(KEPT_PREFIX + ctsHash);
  } catch {
    // Ignore storage errors
  }
}

/** Every circle's news marker, or null when one could not be read. Never wakes the server. */
export async function readMarkers(groupIds: string[]): Promise<Record<string, string> | null> {
  try {
    const markers = await Promise.all(groupIds.map(fetchCircleNews));
    return Object.fromEntries(groupIds.map((id, i) => [id, markers[i]]));
  } catch {
    return null;
  }
}

export function sameMarkers(
  a: Record<string, string> | null | undefined,
  b: Record<string, string> | null | undefined
): boolean {
  if (!a || !b) return false;
  const ids = Object.keys(a);
  return ids.length === Object.keys(b).length && ids.every((id) => a[id] === b[id]);
}
