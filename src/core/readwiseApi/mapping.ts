/**
 * Pure mapping from Readwise v2 API payloads to Marge's `ParsedImport`.
 *
 * Why `sourceKind: 'readwise-csv'` on purpose: the Readwise API and the
 * Readwise CSV export are two views of the same account, and they share
 * the same numeric highlight/book ids. The core merge layer keys
 * same-source dedupe by `${sourceKind}:${externalKey}`; by deliberately
 * reusing `'readwise-csv'` here, a highlight fetched from the API and
 * the same highlight in a CSV export collapse to one record instead of
 * being proposed as a cross-source duplicate. Capability flags are the
 * CSV adapter's (external ids, locations, chapters, colours and
 * timestamps present), which the API also supplies.
 *
 * Conventions mirrored from `src/core/readingImport/parsers.ts`:
 * - text goes through `cleanImportedText`, colours through
 *   `normalizeColor`, timestamps through `parseImportedDate`, and
 *   locations through `parseLocation` when only a raw string is given;
 * - a book becomes a `ParsedBook` only when it ends up with at least one
 *   kept highlight (the file parsers likewise never emit empty books).
 *   `parseReadwiseApiBook` still returns the bare book for testing;
 * - repeated-quote ordinals follow the parsers' rule: assigned only
 *   when every occurrence has a distinct finite `locationStart`.
 *
 * Ordering is fully deterministic and input-order independent:
 * - books sort by (title, author, sourceKey), case-insensitively;
 * - highlights sort by (locationStart, locationEnd, createdAt,
 *   external id, canonical contents), with missing locations last;
 * - duplicate book/highlight ids resolve to a single canonical winner
 *   (newest `updatedAt`, then most complete, then lexicographic).
 *
 * Article/other categories are skipped: when a book carries a
 * `category` that is present and is not "book"/"books", the book and its
 * highlights are ignored rather than mis-filed as a book. Highlights
 * whose book was not fetched (the normal incremental case) become an
 * "Untitled" placeholder book keyed by the Readwise book id, so no
 * quote is lost and a later full sync can re-home them.
 *
 * The mapper is total: `null`, scalars, arrays at the wrong level, and
 * malformed entries yield an (empty) import or are skipped, never a
 * throw. Colour names, tags, URLs and favourite flags have no field in
 * `ParsedHighlight` and are not carried over; discarded/deleted and
 * empty highlights are dropped.
 */

import { normalizeText } from '../textNormalize';
import {
  cleanImportedText,
  dedupeKey,
  normalizeColor,
  parseImportedDate,
  parseLocation,
} from '../readingImport/normalize';
import {
  ADAPTER_CAPABILITIES,
  type ParsedBook,
  type ParsedHighlight,
  type ParsedImport,
} from '../readingImport/types';
import type { ReadwiseBook, ReadwiseHighlight } from './types';

/** Deliberately the CSV kind: see the module doc above. */
export const READWISE_API_SOURCE_KIND = 'readwise-csv' as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** String form of a scalar id/label field; undefined for anything else. */
function scalarString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Display-cleaned scalar text; undefined when missing or whitespace-only. */
function cleanScalar(value: unknown): string | undefined {
  const raw =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : undefined;
  if (raw === undefined) return undefined;
  const cleaned = cleanImportedText(raw);
  return cleaned === '' ? undefined : cleaned;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim().replace(/,/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function firstScalar(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = scalarString(rec[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function firstClean(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = cleanScalar(rec[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function isDiscarded(rec: Record<string, unknown>): boolean {
  const flag = (v: unknown): boolean => v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
  return (
    flag(rec.is_discard) ||
    flag(rec.isDiscard) ||
    flag(rec.discarded) ||
    flag(rec.is_deleted) ||
    flag(rec.isDeleted) ||
    flag(rec.deleted)
  );
}

function timestampMs(value: string | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Numeric-aware compare for external ids; missing ids sort last. */
function compareExternalIds(a: string | undefined, b: string | undefined): number {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const aNum = /^\d+$/.test(a) ? a.replace(/^0+(?=\d)/, '') : undefined;
  const bNum = /^\d+$/.test(b) ? b.replace(/^0+(?=\d)/, '') : undefined;
  if (aNum !== undefined && bNum !== undefined) {
    if (aNum.length !== bNum.length) return aNum.length - bNum.length;
    return compareStrings(aNum, bNum);
  }
  return compareStrings(a, b);
}

function canonicalHighlight(h: ParsedHighlight): string {
  return [
    h.kind,
    h.externalKey ?? '',
    h.quote ?? '',
    h.note ?? '',
    h.location ?? '',
    h.chapter ?? '',
    h.color ?? '',
    h.createdAt ?? '',
    h.updatedAt ?? '',
  ].join('\u0000');
}

function highlightCompleteness(h: ParsedHighlight): number {
  let score = 0;
  if (h.quote) score += 3 + Math.min(10, Math.floor(h.quote.length / 40));
  if (h.note) score += 2;
  if (h.location) score += 1;
  if (h.chapter) score += 1;
  if (h.color) score += 1;
  if (h.createdAt) score += 1;
  if (h.updatedAt) score += 1;
  if (h.externalKey) score += 1;
  return score;
}

/**
 * Canonical winner among duplicates of one highlight id: newest
 * `updatedAt`, then most complete, then lexicographically smallest
 * canonical form. Independent of input order.
 */
function pickHighlightWinner(a: ParsedHighlight, b: ParsedHighlight): ParsedHighlight {
  const updatedA = timestampMs(a.updatedAt);
  const updatedB = timestampMs(b.updatedAt);
  if (updatedA !== updatedB) return updatedA > updatedB ? a : b;
  const scoreA = highlightCompleteness(a);
  const scoreB = highlightCompleteness(b);
  if (scoreA !== scoreB) return scoreA > scoreB ? a : b;
  return compareStrings(canonicalHighlight(a), canonicalHighlight(b)) <= 0 ? a : b;
}

interface ParsedHighlightInternal {
  highlight: ParsedHighlight;
  bookId?: string;
  bookTitle?: string;
  bookAuthor?: string;
}

/**
 * Map one raw Readwise highlight. Returns null for discarded/deleted,
 * empty (no quote and no note), and non-object entries.
 */
function parseHighlightInternal(raw: unknown): ParsedHighlightInternal | null {
  if (!isRecord(raw)) return null;
  if (isDiscarded(raw)) return null;

  const text = firstClean(raw, ['text', 'highlighted_text', 'quote']);
  const note = firstClean(raw, ['note', 'notes']);
  if (!text && !note) return null;

  const highlight: ParsedHighlight = { kind: text ? 'highlight' : 'note' };
  const externalKey = firstScalar(raw, ['id', 'highlight_id', 'external_id', 'externalKey']);
  if (externalKey !== undefined) highlight.externalKey = externalKey;
  if (text) highlight.quote = text;
  if (note) highlight.note = note;

  const locationType = firstScalar(raw, ['location_type', 'locationType'])?.toLowerCase();
  let locationStart = finiteNumber(raw.location_start ?? raw.locationStart);
  let locationEnd = finiteNumber(raw.location_end ?? raw.locationEnd);
  const rawLocation = scalarString(raw.location);
  if (rawLocation !== undefined) {
    const parsed = parseLocation(rawLocation);
    if (locationStart === undefined) locationStart = parsed.locationStart;
    if (locationEnd === undefined) locationEnd = parsed.locationEnd;
  }
  const location =
    rawLocation ??
    (locationStart !== undefined
      ? locationEnd !== undefined
        ? `${locationStart}-${locationEnd}`
        : `${locationStart}`
      : undefined);
  if (location !== undefined) highlight.location = location;
  if (locationStart !== undefined) highlight.locationStart = locationStart;
  if (locationEnd !== undefined) highlight.locationEnd = locationEnd;

  const page =
    firstScalar(raw, ['page', 'page_number']) ??
    (locationType === 'page' && rawLocation !== undefined
      ? rawLocation.replace(/^page\s+/i, '').trim() || undefined
      : undefined);
  if (page !== undefined) highlight.page = page;

  const chapter = firstClean(raw, ['chapter', 'chapter_title', 'section']);
  if (chapter !== undefined) highlight.chapter = chapter;

  const color = normalizeColor(firstScalar(raw, ['color', 'colour']));
  if (color !== undefined) highlight.color = color;

  const createdAt = parseImportedDate(
    firstScalar(raw, ['highlighted_at', 'highlightedAt', 'created_at', 'createdAt'])
  );
  if (createdAt !== undefined) highlight.createdAt = createdAt;
  const updatedAt = parseImportedDate(firstScalar(raw, ['updated_at', 'updatedAt']));
  if (updatedAt !== undefined) highlight.updatedAt = updatedAt;

  const internal: ParsedHighlightInternal = { highlight };
  const bookId = firstScalar(raw, ['book_id', 'bookId']);
  if (bookId !== undefined) internal.bookId = bookId;
  const bookTitle = firstClean(raw, ['book_title', 'bookTitle']);
  // A bare `title` on a highlight is only trusted when it cannot be the
  // quote itself; the classic API does not send one, so this is a
  // tolerant fallback for relays that embed book metadata.
  const fallbackTitle = bookTitle ?? (bookId === undefined ? firstClean(raw, ['title']) : undefined);
  if (fallbackTitle !== undefined) internal.bookTitle = fallbackTitle;
  const bookAuthor = firstClean(raw, ['book_author', 'bookAuthor', 'author']);
  if (bookAuthor !== undefined) internal.bookAuthor = bookAuthor;
  return internal;
}

/**
 * Map one raw Readwise highlight to a `ParsedHighlight`, or null when it
 * is discarded, deleted, empty, or not an object. Exported for tests.
 */
export function parseReadwiseApiHighlight(raw: unknown): ParsedHighlight | null {
  const parsed = parseHighlightInternal(raw);
  return parsed ? parsed.highlight : null;
}

interface ParsedBookInternal {
  book: ParsedBook;
  updatedMs: number;
}

function bookCompleteness(book: ParsedBook): number {
  let score = 0;
  if (book.title && book.title !== 'Untitled') score += 1;
  if (book.author) score += 2;
  const ids = book.identifiers ?? {};
  if (ids.asin) score += 3;
  if (ids.isbn) score += 2;
  if (ids.bookId) score += 1;
  if (book.progress !== undefined) score += 1;
  return score;
}

function canonicalBook(book: ParsedBook): string {
  const ids = book.identifiers ?? {};
  return [
    book.title,
    book.author ?? '',
    book.sourceKey ?? '',
    ids.asin ?? '',
    ids.isbn ?? '',
    ids.bookId ?? '',
    book.progress === undefined ? '' : String(book.progress),
  ].join('\u0000');
}

/** Negative when `a` is the canonical keeper. Order-independent. */
function compareBookCandidates(a: ParsedBookInternal, b: ParsedBookInternal): number {
  if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
  const byCompleteness = bookCompleteness(b.book) - bookCompleteness(a.book);
  if (byCompleteness !== 0) return byCompleteness;
  return compareStrings(
    `${canonicalBook(a.book)}\u0000${a.updatedMs}`,
    `${canonicalBook(b.book)}\u0000${b.updatedMs}`
  );
}

function parseBookInternal(raw: unknown): ParsedBookInternal | null {
  if (!isRecord(raw)) return null;
  const category = firstScalar(raw, ['category'])?.toLowerCase();
  if (category !== undefined && category !== 'book' && category !== 'books') return null;

  const title = firstClean(raw, ['title', 'book_title', 'name']) ?? 'Untitled';
  const book: ParsedBook = { title, highlights: [] };
  const author = firstClean(raw, ['author', 'authors']);
  if (author !== undefined) book.author = author;

  const sourceKey = firstScalar(raw, ['id', 'book_id', 'bookId']);
  if (sourceKey !== undefined) book.sourceKey = sourceKey;

  const identifiers: Record<string, string> = {};
  const asin = firstScalar(raw, ['asin', 'amazon_asin']);
  if (asin !== undefined) identifiers.asin = asin;
  const isbn = firstScalar(raw, ['isbn', 'isbn13', 'isbn10']);
  if (isbn !== undefined) identifiers.isbn = isbn;
  if (sourceKey !== undefined) identifiers.bookId = sourceKey;
  if (Object.keys(identifiers).length > 0) book.identifiers = identifiers;

  const progressRaw = finiteNumber(raw.progress);
  if (progressRaw !== undefined) {
    const frac = progressRaw > 1 ? progressRaw / 100 : progressRaw;
    if (frac >= 0 && frac <= 1) book.progress = frac;
  }

  const updated = parseImportedDate(firstScalar(raw, ['updated_at', 'updatedAt']));
  return { book, updatedMs: timestampMs(updated) };
}

/**
 * Map one raw Readwise book to a bare `ParsedBook` (no highlights), or
 * null for non-objects and non-book categories (articles etc.).
 * Exported for tests.
 */
export function parseReadwiseApiBook(raw: unknown): ParsedBook | null {
  const parsed = parseBookInternal(raw);
  return parsed ? parsed.book : null;
}

/**
 * Accept a bare results array or a paginated envelope (`{ results }`);
 * anything else yields no entries.
 */
function extractResults(input: unknown): unknown[] {
  if (Array.isArray(input)) return input;
  if (isRecord(input)) {
    if (Array.isArray(input.results)) return input.results;
    if (Array.isArray(input.items)) return input.items;
  }
  return [];
}

function normalizedTitleKey(title: string, author: string | undefined): string {
  return `${normalizeText(title)}|${normalizeText(author ?? '')}`;
}

function compareHighlights(a: ParsedHighlight, b: ParsedHighlight): number {
  const startA = a.locationStart ?? Number.POSITIVE_INFINITY;
  const startB = b.locationStart ?? Number.POSITIVE_INFINITY;
  if (startA !== startB) return startA - startB;
  const endA = a.locationEnd ?? Number.POSITIVE_INFINITY;
  const endB = b.locationEnd ?? Number.POSITIVE_INFINITY;
  if (endA !== endB) return endA - endB;
  const byCreated = compareStrings(a.createdAt ?? '', b.createdAt ?? '');
  if (byCreated !== 0) return byCreated;
  const byId = compareExternalIds(a.externalKey, b.externalKey);
  if (byId !== 0) return byId;
  return compareStrings(canonicalHighlight(a), canonicalHighlight(b));
}

function compareBooks(a: ParsedBook, b: ParsedBook): number {
  const byTitle = compareStrings(a.title.toLowerCase(), b.title.toLowerCase());
  if (byTitle !== 0) return byTitle;
  const byAuthor = compareStrings((a.author ?? '').toLowerCase(), (b.author ?? '').toLowerCase());
  if (byAuthor !== 0) return byAuthor;
  const byKey = compareExternalIds(a.sourceKey, b.sourceKey);
  if (byKey !== 0) return byKey;
  return compareStrings(JSON.stringify(a.identifiers ?? {}), JSON.stringify(b.identifiers ?? {}));
}

/**
 * Same rule as the file parsers: ordinal 1..n by `locationStart` for a
 * repeated normalized quote, only when every occurrence has a finite,
 * distinct start. Runs after sorting, on the kept highlights.
 */
function assignQuoteOrdinals(book: ParsedBook): void {
  const groups = new Map<string, ParsedHighlight[]>();
  for (const h of book.highlights) {
    if (!h.quote) continue;
    const key = normalizeText(h.quote);
    const group = groups.get(key);
    if (group) group.push(h);
    else groups.set(key, [h]);
  }
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const starts = group.map((h) => h.locationStart);
    const reliable =
      starts.every((s) => typeof s === 'number' && Number.isFinite(s)) &&
      new Set(starts).size === group.length;
    if (!reliable) {
      for (const h of group) delete h.ordinal;
      continue;
    }
    const ranked = [...group].sort((x, y) => (x.locationStart as number) - (y.locationStart as number));
    ranked.forEach((h, i) => {
      h.ordinal = i + 1;
    });
  }
}

interface BookGroup {
  book: ParsedBook;
  byDedupeKey: Map<string, ParsedHighlight>;
}

/**
 * Map Readwise v2 books + highlights into a `ParsedImport`.
 *
 * `books`/`highlights` may each be a results array or a page envelope
 * (`{ results: [...] }`); any other shape contributes no entries. The
 * function never throws.
 */
export function mapReadwiseApiToParsedImport(books: unknown, highlights: unknown): ParsedImport {
  const empty: ParsedImport = {
    sourceKind: READWISE_API_SOURCE_KIND,
    books: [],
    capabilities: ADAPTER_CAPABILITIES[READWISE_API_SOURCE_KIND],
  };
  try {
    // --- Resolve books (deduped by Readwise id, else title+author) -------
    // Pre-scan for explicitly non-book categories (articles etc.) so their
    // highlights are dropped instead of becoming orphan placeholders.
    const excludedBookIds = new Set<string>();
    const bookCategoryBookIds = new Set<string>();
    for (const raw of extractResults(books)) {
      if (!isRecord(raw)) continue;
      const rawId = firstScalar(raw, ['id', 'book_id', 'bookId']);
      const rawCategory = firstScalar(raw, ['category'])?.toLowerCase();
      if (rawId === undefined || rawCategory === undefined) continue;
      if (rawCategory === 'book' || rawCategory === 'books') bookCategoryBookIds.add(rawId);
      else excludedBookIds.add(rawId);
    }
    for (const id of bookCategoryBookIds) excludedBookIds.delete(id);

    const candidates: ParsedBookInternal[] = [];
    for (const raw of extractResults(books)) {
      const parsed = parseBookInternal(raw);
      if (parsed) candidates.push(parsed);
    }
    const candidatesByGroup = new Map<string, ParsedBookInternal[]>();
    for (const candidate of candidates) {
      const key = candidate.book.sourceKey
        ? `id:${candidate.book.sourceKey}`
        : `ta:${normalizedTitleKey(candidate.book.title, candidate.book.author)}`;
      const list = candidatesByGroup.get(key);
      if (list) list.push(candidate);
      else candidatesByGroup.set(key, [candidate]);
    }

    const groups = new Map<string, BookGroup>();
    const groupKeyBySourceKey = new Map<string, string>();
    const groupKeyByTitleAuthor = new Map<string, string>();
    const groupKeysByTitle = new Map<string, string[]>();

    for (const [groupKey, list] of candidatesByGroup) {
      const ranked = [...list].sort(compareBookCandidates);
      const winner = ranked[0].book;
      const book: ParsedBook = { title: winner.title, highlights: [] };
      if (winner.author !== undefined) book.author = winner.author;
      if (winner.sourceKey !== undefined) book.sourceKey = winner.sourceKey;
      const identifiers: Record<string, string> = {};
      for (const candidate of ranked) {
        for (const [k, v] of Object.entries(candidate.book.identifiers ?? {})) {
          if (identifiers[k] === undefined) identifiers[k] = v;
        }
      }
      const orderedIdentifiers: Record<string, string> = {};
      for (const k of ['asin', 'isbn', 'bookId'] as const) {
        if (identifiers[k] !== undefined) orderedIdentifiers[k] = identifiers[k];
      }
      for (const k of Object.keys(identifiers).sort(compareStrings)) {
        if (orderedIdentifiers[k] === undefined) orderedIdentifiers[k] = identifiers[k];
      }
      if (Object.keys(orderedIdentifiers).length > 0) book.identifiers = orderedIdentifiers;
      let progress: number | undefined;
      for (const candidate of ranked) {
        const p = candidate.book.progress;
        if (p !== undefined) progress = progress === undefined ? p : Math.max(progress, p);
      }
      if (winner.progress !== undefined) progress = winner.progress;
      else if (progress !== undefined) book.progress = progress;

      groups.set(groupKey, { book, byDedupeKey: new Map() });
      if (book.sourceKey !== undefined) groupKeyBySourceKey.set(book.sourceKey, groupKey);
      groupKeyByTitleAuthor.set(normalizedTitleKey(book.title, book.author), groupKey);
      const titleKey = normalizeText(book.title);
      const titleList = groupKeysByTitle.get(titleKey);
      if (titleList) titleList.push(groupKey);
      else groupKeysByTitle.set(titleKey, [groupKey]);
    }

    const ensureGroup = (groupKey: string, makeBook: () => ParsedBook): BookGroup => {
      let group = groups.get(groupKey);
      if (!group) {
        group = { book: makeBook(), byDedupeKey: new Map() };
        groups.set(groupKey, group);
      }
      return group;
    };

    // --- Attach highlights ------------------------------------------------
    for (const raw of extractResults(highlights)) {
      const parsed = parseHighlightInternal(raw);
      if (!parsed) continue;
      if (parsed.bookId !== undefined && excludedBookIds.has(parsed.bookId)) continue;
      const { highlight } = parsed;

      let group: BookGroup;
      if (parsed.bookId !== undefined) {
        const known = groupKeyBySourceKey.get(parsed.bookId);
        const groupKey = known ?? `id:${parsed.bookId}`;
        group = ensureGroup(groupKey, () => {
          const book: ParsedBook = {
            title: parsed.bookTitle ?? 'Untitled',
            highlights: [],
            sourceKey: parsed.bookId as string,
            identifiers: { bookId: parsed.bookId as string },
          };
          if (parsed.bookAuthor !== undefined) book.author = parsed.bookAuthor;
          return book;
        });
        if (known === undefined) groupKeyBySourceKey.set(parsed.bookId, groupKey);
      } else if (parsed.bookTitle !== undefined) {
        const withAuthor = groupKeyByTitleAuthor.get(
          normalizedTitleKey(parsed.bookTitle, parsed.bookAuthor)
        );
        const titleMatches = groupKeysByTitle.get(normalizeText(parsed.bookTitle)) ?? [];
        const titleOnly = withAuthor ?? (titleMatches.length === 1 ? titleMatches[0] : undefined);
        if (titleOnly !== undefined) {
          group = groups.get(titleOnly) as BookGroup;
        } else {
          const groupKey = `ta:${normalizedTitleKey(parsed.bookTitle, parsed.bookAuthor)}`;
          group = ensureGroup(groupKey, () => {
            const book: ParsedBook = { title: parsed.bookTitle as string, highlights: [] };
            if (parsed.bookAuthor !== undefined) book.author = parsed.bookAuthor;
            return book;
          });
        }
      } else {
        group = ensureGroup('orphan:untitled', () => ({ title: 'Untitled', highlights: [] }));
      }

      const key = dedupeKey(READWISE_API_SOURCE_KIND, highlight);
      const existing = group.byDedupeKey.get(key);
      group.byDedupeKey.set(key, existing ? pickHighlightWinner(existing, highlight) : highlight);
    }

    // --- Finalize: sort, drop highlight-less books, assign ordinals -------
    const outBooks: ParsedBook[] = [];
    for (const group of groups.values()) {
      if (group.byDedupeKey.size === 0) continue;
      const book: ParsedBook = { ...group.book, highlights: [...group.byDedupeKey.values()] };
      book.highlights.sort(compareHighlights);
      assignQuoteOrdinals(book);
      outBooks.push(book);
    }
    outBooks.sort(compareBooks);

    return {
      sourceKind: READWISE_API_SOURCE_KIND,
      books: outBooks,
      capabilities: ADAPTER_CAPABILITIES[READWISE_API_SOURCE_KIND],
    };
  } catch {
    return empty;
  }
}

/** Type-narrowing convenience for callers holding typed payloads. */
export type ReadwiseApiBookInput = ReadwiseBook | ReadwiseBook[] | unknown;
export type ReadwiseApiHighlightInput = ReadwiseHighlight | ReadwiseHighlight[] | unknown;