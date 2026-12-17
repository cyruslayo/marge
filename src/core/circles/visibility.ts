/**
 * Spoiler-safe visibility and Catch-me-up cursors for circle items.
 *
 * Two reader modes, deliberately asymmetric:
 *
 * - EPUB reader (`hasLocalEpub: true`) has a trustworthy local position, so
 *   visibility is gated on the anchor's `relativeProgress` against the
 *   reader's `confirmedFraction` under conservative shield semantics: an
 *   item shows only when it has a valid (finite, in [0, 1]) anchor at or
 *   below the confirmed fraction. Unknown/unmappable anchors are NEVER
 *   shown in this mode — there are no quote/reveal overrides — because an
 *   unmappable anchor might be far ahead in the reader's edition.
 *
 * - Companion reader (`hasLocalEpub: false`) has no position in the book, so
 *   an approximate fraction must never reveal friends' items. An item shows
 *   ONLY when (a) its normalized quote exactly matches one of the reader's
 *   own highlighted/imported quotes, or (b) its chapter label is explicitly
 *   in `revealedChapterLabels`, or (c) its id is explicitly in
 *   `revealedItemIds`. Revealing one chapter reveals only that chapter —
 *   never later ones — and when chapter mapping is absent only (a) and (c)
 *   can ever match. `confirmedFraction` is ignored in this mode.
 *
 * Catch-up is cursor-based over the visible items only, ordered by
 * (createdAt, id): `catchUpItems` returns what arrived after the reader's
 * last-seen cursor, and cursors only ever move forward. No per-reader pace
 * fields ever appear in outputs — results are the shared items plus cursors.
 *
 * Duplicate ids (synced copies of one item that may differ in fields) are
 * FAIL-CLOSED: an id is visible only if EVERY copy of that id is visible
 * to the reader. If any copy disagrees (hidden, unmappable, or beyond the
 * reader's fraction), the id is omitted entirely — a fabricated or stale
 * visible-looking copy can never reveal a genuine hidden spoiler sharing
 * its id. Among all-visible copies the representative is the latest
 * createdAt, then a deterministic structural tie-break, so results are
 * independent of input order. See canonicalItemsById.
 */

import { normalizeText } from '../textNormalize';

export type CircleItemKind = 'annotation' | 'lounge_message' | 'milestone' | 'session_change';

export interface CircleItem {
  id: string;
  kind: CircleItemKind;
  /** Creation time, epoch ms. */
  createdAt: number;
  /** EPUB anchor position in [0, 1]; null/undefined/out-of-range = unmappable. */
  relativeProgress?: number | null;
  /** Quoted text for annotations/highlights, when known. */
  quoteText?: string | null;
  /** Chapter label for chapter-scoped items, when known. */
  chapterLabel?: string | null;
}

export interface SeenCursor {
  createdAt: number;
  id: string;
}

export interface ReaderState {
  hasLocalEpub: boolean;
  /** Furthest fraction this reader has confirmed reading to. EPUB mode only. */
  confirmedFraction: number;
  /** The reader's own highlighted/imported quotes (companion mode). */
  ownHighlightQuotes?: readonly string[];
  /** Chapter labels the reader has explicitly revealed (companion mode). */
  revealedChapterLabels?: readonly string[];
  /** Item ids the reader has explicitly revealed (companion mode). */
  revealedItemIds?: readonly string[];
  /** Last-seen catch-up cursor, or null when nothing has been seen. */
  lastSeenCursor?: SeenCursor | null;
}

export interface CatchUpOptions {
  /** Cursor to read after; defaults to the reader's `lastSeenCursor`. */
  cursor?: SeenCursor | null;
}

function itemTime(item: CircleItem): number {
  return typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0;
}

function itemId(item: CircleItem): string {
  return typeof item.id === 'string' ? item.id : String(item.id ?? '');
}

/** Total order for catch-up: (createdAt, id), both ascending. */
export function compareItems(a: CircleItem, b: CircleItem): number {
  const timeDiff = itemTime(a) - itemTime(b);
  if (timeDiff !== 0) return timeDiff;
  const idA = itemId(a);
  const idB = itemId(b);
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

/** Cursor pointing at `item` (for use as a last-seen marker). */
export function cursorFromItem(item: CircleItem): SeenCursor {
  return { createdAt: itemTime(item), id: itemId(item) };
}

/** -1/0/1 comparison of two cursors in catch-up order. */
export function compareSeenCursors(a: SeenCursor, b: SeenCursor): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function validCursor(cursor: SeenCursor | null | undefined): SeenCursor | null {
  if (!cursor || typeof cursor !== 'object') return null;
  if (typeof cursor.createdAt !== 'number' || !Number.isFinite(cursor.createdAt)) return null;
  if (typeof cursor.id !== 'string') return null;
  return { createdAt: cursor.createdAt, id: cursor.id };
}

/** True when `item` sorts strictly after `cursor` in catch-up order. */
export function isAfterCursor(item: CircleItem, cursor: SeenCursor): boolean {
  return compareSeenCursors(cursorFromItem(item), cursor) > 0;
}

function clampedConfirmedFraction(reader: ReaderState): number {
  const value = reader.confirmedFraction;
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function isMappableProgress(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function normalizedQuoteSet(quotes: readonly string[] | undefined): Set<string> {
  const set = new Set<string>();
  for (const quote of quotes ?? []) {
    if (typeof quote !== 'string') continue;
    const normalized = normalizeText(quote);
    if (normalized !== '') set.add(normalized);
  }
  return set;
}

function trimmedLabelSet(labels: readonly string[] | undefined): Set<string> {
  const set = new Set<string>();
  for (const label of labels ?? []) {
    if (typeof label !== 'string') continue;
    const trimmed = label.trim();
    if (trimmed !== '') set.add(trimmed);
  }
  return set;
}

/**
 * Visibility predicate for one reader, with the reader-derived sets
 * computed once. A single copy is visible per the module-doc rules;
 * duplicate-id policy (ALL copies must be visible) lives in
 * canonicalItemsById.
 */
function makeVisibilityPredicate(reader: ReaderState): (item: CircleItem) => boolean {
  const confirmedFraction = clampedConfirmedFraction(reader);
  const ownQuotes = normalizedQuoteSet(reader.ownHighlightQuotes);
  const revealedLabels = trimmedLabelSet(reader.revealedChapterLabels);
  const revealedIds = new Set(reader.revealedItemIds ?? []);
  if (reader.hasLocalEpub) {
    // Conservative shield: valid anchor at/below the confirmed fraction only.
    // No quote or reveal overrides in this mode (see module doc).
    return (item) =>
      isMappableProgress(item.relativeProgress) && item.relativeProgress <= confirmedFraction;
  }
  // Companion mode: own-quote match, explicit chapter reveal, or explicit
  // item reveal. Fractions are never consulted.
  return (item) => {
    if (typeof item.quoteText === 'string') {
      const normalized = normalizeText(item.quoteText);
      if (normalized !== '' && ownQuotes.has(normalized)) return true;
    }
    if (
      typeof item.chapterLabel === 'string' &&
      item.chapterLabel.trim() !== '' &&
      revealedLabels.has(item.chapterLabel.trim())
    ) {
      return true;
    }
    return revealedIds.has(item.id);
  };
}

/**
 * Type-tagged encoding of a value for canonical copy comparison. Every
 * own key is listed (sorted), and each value carries its type, so missing,
 * `undefined`, and `null` — and values like `NaN` or `"null"` — all encode
 * differently: no two distinguishable plain-data copies share a key.
 * Circular references encode as a marker instead of recursing forever.
 */
function encodeCanonicalValue(value: unknown, seen: Set<object>): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return `string:${JSON.stringify(value)}`;
    case 'number':
      return `number:${Object.is(value, -0) ? '-0' : String(value)}`;
    case 'boolean':
      return `boolean:${String(value)}`;
    case 'bigint':
      return `bigint:${String(value)}`;
    case 'symbol':
      return `symbol:${String(value)}`;
    case 'function':
      return `function:${String(value)}`;
    case 'object':
      break;
    default:
      return `other:${String(value)}`;
  }
  if (value instanceof Date) return `date:${String(value.getTime())}`;
  if (value instanceof RegExp) return `regexp:${String(value)}`;
  if (seen.has(value)) return 'circular';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `array:[${value.map((entry) => encodeCanonicalValue(entry, seen)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${encodeCanonicalValue(record[key], seen)}`,
    );
    return `object:{${entries.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function canonicalCopyKey(item: CircleItem): string {
  try {
    return encodeCanonicalValue(item, new Set());
  } catch {
    // Exotic objects (e.g. throwing getters) still need a stable key.
    return encodeCanonicalValue(
      {
        kind: item.kind ?? null,
        createdAt: item.createdAt ?? null,
        relativeProgress: item.relativeProgress ?? null,
        quoteText: item.quoteText ?? null,
        chapterLabel: item.chapterLabel ?? null,
      },
      new Set(),
    );
  }
}

/**
 * Whether `candidate` should replace `incumbent` as the canonical copy of
 * their shared id: the latest `createdAt` wins, then the lexicographically
 * larger canonical copy key. Depends only on the copies themselves, never
 * on their order in the input array. (Which ids are shown at all is a
 * separate, fail-closed decision — see canonicalItemsById.)
 */
function candidateBeats(candidate: CircleItem, incumbent: CircleItem): boolean {
  const candidateTime = itemTime(candidate);
  const incumbentTime = itemTime(incumbent);
  if (candidateTime !== incumbentTime) return candidateTime > incumbentTime;
  return canonicalCopyKey(candidate) > canonicalCopyKey(incumbent);
}

/**
 * One canonical representative per item id: duplicates (synced copies of
 * the same item, possibly with differing fields) collapse to a single
 * copy, chosen by candidateBeats (latest `createdAt`, then structural
 * key), so the result is independent of input permutation.
 *
 * With a `reader`, an id's representative is included ONLY if every copy
 * of that id is visible to the reader (fail-closed intersection): if any
 * duplicate copy is hidden or disagrees, the id is omitted entirely and
 * can never reveal a spoiler through a visible-looking copy. Without a
 * reader, every id's structural representative is returned — that form
 * is for structural canonicalization only and is NOT spoiler-safe; pass
 * a reader wherever visibility matters.
 */
export function canonicalItemsById(
  items: readonly CircleItem[],
  reader?: ReaderState,
): CircleItem[] {
  const copiesById = new Map<string, CircleItem[]>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = itemId(item);
    const copies = copiesById.get(id);
    if (copies) copies.push(item);
    else copiesById.set(id, [item]);
  }
  const isVisible = reader ? makeVisibilityPredicate(reader) : null;
  const representatives: CircleItem[] = [];
  for (const copies of copiesById.values()) {
    let representative = copies[0];
    for (const copy of copies.slice(1)) {
      if (candidateBeats(copy, representative)) representative = copy;
    }
    if (!isVisible || copies.every((copy) => isVisible(copy))) {
      representatives.push(representative);
    }
  }
  return representatives.sort(compareItems);
}

/**
 * Items visible to `reader`, sorted by (createdAt, id), at most one per id.
 * Fail-closed for duplicates (see canonicalItemsById): an id appears
 * only when EVERY copy of it is visible to the reader, represented by the
 * latest/canonical copy. See the module doc for the EPUB vs companion
 * rules.
 */
export function visibleItemsForReader(
  items: readonly CircleItem[],
  reader: ReaderState,
): CircleItem[] {
  return canonicalItemsById(items, reader);
}

/**
 * Visible items created after the reader's cursor (opts.cursor overrides
 * the reader's `lastSeenCursor`; null means "from the beginning"), in
 * (createdAt, id) order with no duplicates. Does not mutate reader state.
 */
export function catchUpItems(
  items: readonly CircleItem[],
  reader: ReaderState,
  opts?: CatchUpOptions,
): CircleItem[] {
  const cursor =
    opts && opts.cursor !== undefined
      ? validCursor(opts.cursor)
      : validCursor(reader.lastSeenCursor ?? null);
  const visible = visibleItemsForReader(items, reader);
  if (!cursor) return visible;
  return visible.filter((item) => isAfterCursor(item, cursor));
}

/**
 * The furthest cursor among `items` and `currentCursor`: the maximum in
 * (createdAt, id) order. Never moves backward; passing the result back in
 * is a no-op (idempotent). Returns a fresh object; `currentCursor` wins
 * ties. Empty items return the current cursor (or null).
 *
 * Duplicate ids are canonicalized by id first (`canonicalItemsById`), so
 * the result matches the representative `visibleItemsForReader` would
 * show. Pass `reader` (as `markItemsSeen` does) and only ids visible
 * under ALL their copies are considered: a hidden duplicate never pushes
 * the cursor past itself, never gets marked seen, and can never cause a
 * visible copy to be skipped by a later catch-up.
 */
export function nextSeenCursor(
  items: readonly CircleItem[],
  currentCursor: SeenCursor | null | undefined,
  reader?: ReaderState,
): SeenCursor | null {
  let best = validCursor(currentCursor);
  for (const item of canonicalItemsById(items, reader)) {
    const candidate = cursorFromItem(item);
    if (!best || compareSeenCursors(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best ? { ...best } : null;
}

/**
 * Returns a new reader state with `lastSeenCursor` advanced past `items`.
 * Idempotent and monotonic: marking the same items seen twice, or marking
 * older items after newer ones, never moves the cursor backward.
 */
export function markItemsSeen(reader: ReaderState, items: readonly CircleItem[]): ReaderState {
  return {
    ...reader,
    lastSeenCursor: nextSeenCursor(items, reader.lastSeenCursor ?? null, reader),
  };
}