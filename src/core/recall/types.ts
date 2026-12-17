/**
 * Core data types for Marge's local "Recall and Resurface" domain layer.
 *
 * Everything in this module is pure: no storage, network, model, clock, or
 * randomness is reached from here. Callers inject vectors, timestamps, and
 * seeds, which keeps the browser worker, Node, and tests in agreement.
 */

/** The kinds of reader-created material that recall can search and resurface. */
export type RecallItemKind = 'highlight' | 'note' | 'quote' | 'capture' | 'transcript';

/**
 * Who may see an item. Defaults (when omitted) to `'private'`, i.e. the
 * reader's own item. `'hidden'` items are never ranked, indexed, or
 * resurfaced.
 */
export type RecallVisibility = 'private' | 'shared' | 'hidden';

/**
 * One searchable unit of recall material: a highlight, note, quote, capture,
 * or transcript fragment owned by the reader.
 */
export interface RecallItem {
  /** Stable unique id. Duplicate ids in an input list are resolved canonically (see `dedupeRecallItems`). */
  id: string;
  kind: RecallItemKind;
  /** Owning book/edition when the item came from a book. */
  bookId?: string;
  bookTitle?: string;
  /** Chapter label or title, for citations and display. */
  chapter?: string;
  /** Reader-facing location label (page, block, offset), for citations. */
  location?: string;
  /** Primary text: the highlighted passage, quote, capture text, or transcript. */
  text: string;
  /** Optional reader note attached to `text`. Indexed and keyword-searched alongside it. */
  note?: string;
  /** Epoch milliseconds when the reader created the item. */
  createdAt: number;
  /** Epoch milliseconds of the last edit, when known. Used only to resolve duplicate ids. */
  updatedAt?: number;
  /**
   * Owner id when known. Resurfacing treats a missing `ownerId` as the
   * reader's own item (the local-first single-reader default); when both the
   * item and the caller supply ids, they must match for the item to be
   * eligible (`selectResurfaceItems`).
   */
  ownerId?: string;
  visibility?: RecallVisibility;
  /** Soft-deleted by the reader. Excluded from search, index, and resurfacing. */
  deleted?: boolean;
  /** Tombstoned by sync. Excluded from search, index, and resurfacing, like `deleted`. */
  tombstoned?: boolean;
  /**
   * Companion-generated material (e.g. a reading companion's capture), as
   * opposed to the reader's own hand-made items. Excluded from resurfacing
   * unless the reader opted in via `includeCompanion`.
   */
  companion?: boolean;
}

/**
 * An embedding vector for one item, produced by an injected model. The domain
 * layer never computes embeddings itself; it only compares vectors whose
 * `modelId` matches the query vector's model.
 */
export interface RecallVector {
  itemId: string;
  modelId: string;
  /** Embedding components. Lengths must match the query vector to be comparable. */
  values: number[];
}

/** Where a result came from, for display as a citation. Only present fields are set. */
export interface RecallCitation {
  bookId?: string;
  bookTitle?: string;
  chapter?: string;
  location?: string;
}

/**
 * A civil (wall-clock) date-time in an explicitly supplied UTC offset.
 *
 * "Civil" means the time as read off a local clock, independent of the host
 * timezone: the caller supplies `utcOffsetMinutes` (minutes to add to UTC to
 * obtain local time, so UTC+05:30 is `330` and UTC-05:00 is `-300` — note
 * this is the negation of `Date#getTimezoneOffset()`). All resurface slot and
 * quiet-hours arithmetic compares these civil fields, so a DST transition in
 * the caller's offset cannot shift a slot by an hour of epoch time.
 * `weekday` uses the JavaScript convention: 0 = Sunday … 6 = Saturday.
 */
export interface CivilDateTime {
  year: number;
  /** 1–12. */
  month: number;
  /** 1–31. */
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday, computed from the date (never host-derived). */
  weekday: number;
}

/** A civil calendar date without a time of day. */
export interface CivilDate {
  year: number;
  month: number;
  day: number;
}