/**
 * Bring Your Reading — import preparation for the UI layer.
 *
 * Pure-ish: parsing stays local (parseImportFile), alignment runs against
 * already-loaded canonical documents, and this module turns a parsed
 * export plus explicit per-book choices into one atomic
 * CommitReadingImportInput for storageClient.commitReadingImport.
 *
 * Guarantees the wizard and tests rely on:
 * - A book is only linked to a library document when the caller chose
 *   that document explicitly. initialChoiceForBook preselects at most a
 *   single high-confidence candidate (or an already-linked record);
 *   medium/low candidates stay undecided until the reader picks one.
 * - Companion records get stable ids, so re-importing the same book
 *   reuses the record instead of duplicating it.
 * - Placed highlights on a linked document become ordinary personal
 *   annotations (one projection per aligned segment), so the existing
 *   Notebook / All Notes see them. Source progress is stored on the
 *   reading record only — never written to reading-position tables.
 */

import {
  alignBookHighlights,
  alignQuoteToDocument,
  collapseSameSourceDuplicates,
  dedupeKey,
  highlightFingerprint,
  importedHighlightId,
  mergeImportedHighlights,
  parseImportFile,
  textFingerprint,
  ADAPTER_CAPABILITIES,
  type AlignmentStatus,
  type BookCandidate,
  type LocalHighlightRecord,
  type ParsedBook,
  type ParsedHighlight,
  type ParsedImport,
  type QuoteAlignment,
  type SourceKind,
} from '../core/readingImport';
import { tickLocalHlc } from '../core/hlc';
import { normalizeText } from '../core/textNormalize';
import type { CanonicalDocument, HighlightColor } from '../core/types';
import {
  PERSONAL_GROUP_ID,
  type CommitReadingImportInput,
  type ImportedHighlightAlignment,
  type ImportedHighlightInput,
  type ReadingRecordInput,
  type SaveAnnotationInput,
  type SourceProgress,
  type StoredImportedHighlight,
  type StoredReadingRecord,
  type VisibleAnnotation,
} from '../workers/rpcTypes';
import { extractCtsAnchor } from './readerHelpers';

/** What to do with one parsed book. A null choice (undecided) never imports. */
export type BookImportChoice =
  | { kind: 'skip' }
  | { kind: 'companion' }
  | { kind: 'document'; docHash: string };

export type BookChoiceState = BookImportChoice | null;

export interface ParsedBookSummary {
  total: number;
  highlights: number;
  notes: number;
  bookmarks: number;
}

export interface ImportPreparationSummary {
  booksImported: number;
  booksSkipped: number;
  readingRecords: number;
  importedHighlights: number;
  annotationsMaterialized: number;
  highlightsPlaced: number;
  highlightsNeedsReview: number;
  highlightsQuoteOnly: number;
  /**
   * Incoming highlights withheld because the reading record already owns
   * the same passage from another source (reported by the merge layer as
   * cross-source duplicate proposals instead of creating duplicates).
   */
  crossSourceDuplicatesProposed: number;
}

export interface PrepareReadingImportOptions {
  parsed: ParsedImport;
  /** Per parsed-book index. Missing/null means undecided (skipped). */
  choices:
    | ReadonlyMap<number, BookChoiceState | undefined>
    | readonly (BookChoiceState | undefined)[];
  /** Canonical documents already loaded for linked choices, by cts_hash. */
  canonicalDocsByHash: ReadonlyMap<string, CanonicalDocument>;
  existingRecords: readonly StoredReadingRecord[];
  existingHighlightsByRecordId?: ReadonlyMap<string, readonly StoredImportedHighlight[]>;
  /** Author id for materialized annotations: the current device user. */
  authorId: string;
  /** One batch id per import attempt; kept stable across retries so undo targets it. */
  batchId: string;
  now?: number;
  sourceFileName?: string;
  /** HLC factory for projections; injectable for deterministic tests. */
  tickHlc?: (nowMs: number) => string;
}

const COLOR_MAP: Record<string, HighlightColor> = {
  amber: 'amber',
  yellow: 'amber',
  gold: 'amber',
  orange: 'amber',
  sage: 'sage',
  green: 'sage',
  sky: 'sky',
  blue: 'sky',
  cyan: 'sky',
  teal: 'sky',
  rose: 'rose',
  pink: 'rose',
  red: 'rose',
  lavender: 'lavender',
  purple: 'lavender',
  violet: 'lavender',
};

/** Map any source colour word onto Marge's five highlight inks. */
export function mapImportColor(raw?: string | null): HighlightColor {
  if (!raw) return 'amber';
  const lower = raw.toLowerCase();
  for (const [word, mapped] of Object.entries(COLOR_MAP)) {
    if (lower.trim() === word) return mapped;
  }
  // Tolerate values like "Highlight (Blue)" or "color: pink".
  for (const [word, mapped] of Object.entries(COLOR_MAP)) {
    if (new RegExp("\\b" + word + "\\b").test(lower)) return mapped;
  }
  return 'amber';
}

const SOURCE_LABELS: Record<string, string> = {
  'kindle-notebook-html': 'Kindle Notebook',
  'kindle-clippings': 'Kindle My Clippings',
  'readwise-csv': 'Readwise',
  'capture-voice': 'Voice capture',
  'capture-text': 'Typed capture',
  'capture-share': 'Shared to Marge',
  unknown: 'Imported',
};

export function sourceLabelForKind(kind?: string | null): string {
  if (!kind) return 'Imported';
  return SOURCE_LABELS[kind] ?? 'Imported';
}

/** Short shelf badge for a source kind, e.g. "Kindle". */
export function sourceBadgeForKind(kind?: string | null): string {
  switch (kind) {
    case 'kindle-notebook-html':
    case 'kindle-clippings':
      return 'Kindle';
    case 'readwise-csv':
      return 'Readwise';
    case 'capture-voice':
      return 'Voice capture';
    case 'capture-text':
    case 'capture-share':
      return 'Capture';
    default:
      if (kind?.startsWith('capture-')) return 'Capture';
      return 'Imported';
  }
}

export function importSourceIdForKind(kind: SourceKind | string): string {
  return "import-source:" + (kind || 'unknown');
}

/** Parse a file locally (no network) and return source-neutral data. */
export function parseReadingImportFile(
  fileName: string,
  content: string | Uint8Array
): ParsedImport {
  return parseImportFile(fileName, content);
}

export function summarizeParsedBook(book: ParsedBook): ParsedBookSummary {
  let highlights = 0;
  let notes = 0;
  let bookmarks = 0;
  for (const h of book.highlights) {
    if (h.kind === 'note') notes++;
    else if (h.kind === 'bookmark') bookmarks++;
    else highlights++;
  }
  return { total: book.highlights.length, highlights, notes, bookmarks };
}

export function summarizeParsedImport(parsed: ParsedImport): ParsedBookSummary & {
  books: number;
} {
  const total: ParsedBookSummary & { books: number } = {
    books: parsed.books.length,
    total: 0,
    highlights: 0,
    notes: 0,
    bookmarks: 0,
  };
  for (const book of parsed.books) {
    const s = summarizeParsedBook(book);
    total.total += s.total;
    total.highlights += s.highlights;
    total.notes += s.notes;
    total.bookmarks += s.bookmarks;
  }
  return total;
}

function sanitizeIdPart(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Stable id for a companion (or to-be-linked) reading record.
 * Prefers a strong external identifier (ASIN/ISBN) so the same book from
 * Kindle and Readwise lands on one record; otherwise fingerprints the
 * normalized title + author.
 */
export function companionRecordIdForBook(book: ParsedBook): string {
  const identifiers = book.identifiers ?? {};
  for (const key of ['asin', 'isbn', 'isbn13', 'isbn10']) {
    const value = identifiers[key]?.trim();
    if (value) {
      const clean = sanitizeIdPart(value);
      if (clean) return "reading:" + key + ":" + clean;
    }
  }
  if (book.sourceKey?.trim()) {
    const clean = sanitizeIdPart(book.sourceKey);
    // Source-scoped keys only help when they look like ASINs; a Readwise
    // numeric id would split the same book across sources, so fall
    // through to the title fingerprint for those.
    if (/^[a-z0-9]{10}$/i.test(clean.replace(/-/g, ''))) return "reading:asin:" + clean;
  }
  const fp = textFingerprint(book.title + "\n" + (book.author ?? ''));
  return "reading:fp:" + fp;
}

/** Deterministic cover palette (mirrors BookCover's muted tones). */
const COVER_PALETTE = [
  '#7c4a3a',
  '#3f5b4c',
  '#4a4f6b',
  '#8a6a2f',
  '#5b3f5e',
  '#2f5561',
  '#6b4f3a',
  '#56633a',
];

export function coverStyleForRecordId(recordId: string): { color: string; paletteIndex: number } {
  let hash = 0;
  for (let i = 0; i < recordId.length; i++) {
    hash = (hash * 31 + recordId.charCodeAt(i)) >>> 0;
  }
  const paletteIndex = hash % COVER_PALETTE.length;
  return { color: COVER_PALETTE[paletteIndex], paletteIndex };
}

/** A fresh, unique batch id. The wizard mints one per parsed file and reuses it on retry. */
export function newImportBatchId(now: number = Date.now()): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  const uniq =
    typeof cryptoObj?.randomUUID === 'function'
      ? cryptoObj.randomUUID()
      : Math.random().toString(36).slice(2) + "-" + Math.random().toString(36).slice(2);
  return "import-" + Math.max(0, Math.floor(now)) + "-" + uniq;
}

/** Source-side progress for a parsed book, stored on the record only. */
export function sourceProgressForBook(book: ParsedBook): SourceProgress | null {
  const progress: SourceProgress = {};
  if (typeof book.progress === 'number' && Number.isFinite(book.progress)) {
    progress.progress = Math.min(1, Math.max(0, book.progress));
  }
  let latest: ParsedHighlight | null = null;
  for (const h of book.highlights) {
    if (typeof h.locationStart !== 'number') continue;
    if (!latest || h.locationStart >= (latest.locationStart ?? -Infinity)) latest = h;
  }
  if (latest) {
    if (latest.location) progress.location = latest.location;
    if (latest.locationStart !== undefined) progress.location_start = latest.locationStart;
    if (latest.locationEnd !== undefined) progress.location_end = latest.locationEnd;
    if (latest.page) progress.page = latest.page;
  }
  let latestStamp: string | undefined;
  for (const h of book.highlights) {
    const stamp = h.updatedAt ?? h.createdAt;
    if (stamp && (!latestStamp || stamp > latestStamp)) latestStamp = stamp;
  }
  if (latestStamp) progress.source_updated_at = latestStamp;
  return Object.keys(progress).length > 0 ? progress : null;
}

export function formatSourceProgressLabel(progress: SourceProgress | null | undefined): string | null {
  if (!progress) return null;
  const parts: string[] = [];
  if (typeof progress.progress === 'number' && Number.isFinite(progress.progress)) {
    parts.push(Math.round(Math.min(1, Math.max(0, progress.progress)) * 100) + "%");
  }
  const location =
    typeof progress.location === 'string' && progress.location.trim()
      ? progress.location.trim()
      : typeof progress.page === 'string' && progress.page.trim()
        ? "page " + progress.page.trim()
        : null;
  if (location) parts.push(location);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function identifiersOverlap(
  a: Record<string, string> | null | undefined,
  b: Record<string, string> | null | undefined
): boolean {
  if (!a || !b) return false;
  const bValues = new Set(Object.values(b).map((v) => v.trim().toLowerCase()).filter(Boolean));
  return Object.values(a).some((v) => bValues.has(v.trim().toLowerCase()));
}

/** True for a Readwise API placeholder: title "Untitled" with no author. */
export function isUntitledPlaceholderBook(book: ParsedBook): boolean {
  return book.title.trim().toLowerCase() === 'untitled' && !(book.author?.trim());
}

function normalizedIdValue(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

const READWISE_BOOK_ID_KEYS = new Set([
  'source_key',
  'sourcekey',
  'readwise_book_id',
  'readwisebookid',
  'bookid',
  'book_id',
]);

const STRONG_IDENTIFIER_KEYS = new Set(['asin', 'isbn', 'isbn13', 'isbn10']);

/**
 * Find the existing record an Untitled Readwise placeholder belongs to,
 * matching only strong identifiers — never title/author (the placeholder
 * has neither):
 * 1. the Readwise book id (sourceKey / identifiers.bookId) against a
 *    record's source_key / readwise_book_id / bookId identifiers;
 * 2. shared ASIN/ISBN identifiers (either side), then the stable
 *    companion id derived from those identifiers.
 * Returns the record plus how it matched, or null when no existing
 * record claims this placeholder.
 */
export function findExistingRecordForUntitledPlaceholder(
  book: ParsedBook,
  existingRecords: readonly StoredReadingRecord[]
): {
  record: StoredReadingRecord;
  via: 'source_key' | 'readwise_book_id' | 'identifier' | 'stable_id';
} | null {
  if (!isUntitledPlaceholderBook(book)) return null;
  const bookIdValues = new Set(
    [
      book.sourceKey,
      book.identifiers?.bookId,
      book.identifiers?.readwise_book_id,
      book.identifiers?.source_key,
    ]
      .map((v) => normalizedIdValue(v))
      .filter(Boolean)
  );
  if (bookIdValues.size > 0) {
    for (const record of existingRecords) {
      for (const [rawKey, rawValue] of Object.entries(record.identifiers ?? {})) {
        const key = rawKey.trim().toLowerCase();
        if (!READWISE_BOOK_ID_KEYS.has(key)) continue;
        if (bookIdValues.has(normalizedIdValue(rawValue))) {
          return {
            record,
            via: key.includes('readwise') ? 'readwise_book_id' : 'source_key',
          };
        }
      }
    }
  }
  const strongValues = new Set<string>();
  for (const [rawKey, rawValue] of Object.entries(book.identifiers ?? {})) {
    if (STRONG_IDENTIFIER_KEYS.has(rawKey.trim().toLowerCase())) {
      const value = normalizedIdValue(rawValue);
      if (value) strongValues.add(value);
    }
  }
  if (strongValues.size > 0) {
    const byStrong = existingRecords.find((record) =>
      Object.entries(record.identifiers ?? {}).some(
        ([rawKey, rawValue]) =>
          STRONG_IDENTIFIER_KEYS.has(rawKey.trim().toLowerCase()) &&
          strongValues.has(normalizedIdValue(rawValue))
      )
    );
    if (byStrong) return { record: byStrong, via: 'identifier' };
    const stableId = companionRecordIdForBook(book);
    const byStableId = existingRecords.find((record) => record.id === stableId);
    if (byStableId) return { record: byStableId, via: 'stable_id' };
  }
  return null;
}

export interface UntitledPlaceholderRehomeDetail {
  index: number;
  status: 'rehomed' | 'unmatched';
  /** The existing record the placeholder now belongs to, when rehomed. */
  record: StoredReadingRecord | null;
  via: 'source_key' | 'readwise_book_id' | 'identifier' | 'stable_id' | null;
}

export interface RehomeUntitledPlaceholdersResult {
  parsed: ParsedImport;
  /** Per-book rehome outcome for Untitled placeholder books only. */
  detailsByIndex: ReadonlyMap<number, UntitledPlaceholderRehomeDetail>;
}

/**
 * Re-home Untitled Readwise placeholder books (highlights whose book
 * was not in the incremental books page) onto existing reading records
 * by Readwise book id / ASIN / ISBN, BEFORE any new record is created.
 * A rehomed book copies its record's title and author (keeping its own
 * sourceKey and identifiers), so committing it joins that book instead
 * of overwriting its title with "Untitled" or duplicating it. The
 * input is never mutated. Placeholders with no matching record are
 * reported as unmatched so the wizard can force an explicit choice
 * (verified shelf book or skip) instead of silently creating a book.
 */
export function rehomeUntitledReadwisePlaceholders(
  parsed: ParsedImport,
  existingRecords: readonly StoredReadingRecord[]
): RehomeUntitledPlaceholdersResult {
  const detailsByIndex = new Map<number, UntitledPlaceholderRehomeDetail>();
  let changed = false;
  const books = parsed.books.map((book, index) => {
    if (!isUntitledPlaceholderBook(book)) return book;
    const match = findExistingRecordForUntitledPlaceholder(book, existingRecords);
    const record =
      match && match.record.title.trim().toLowerCase() !== 'untitled' ? match.record : null;
    if (!record || !match) {
      detailsByIndex.set(index, { index, status: 'unmatched', record: null, via: null });
      return book;
    }
    changed = true;
    detailsByIndex.set(index, { index, status: 'rehomed', record, via: match.via });
    const identifiers: Record<string, string> = {
      ...(record.identifiers ?? {}),
      ...(book.identifiers ?? {}),
    };
    if (book.sourceKey?.trim()) {
      identifiers.source_key = book.sourceKey.trim();
      identifiers.readwise_book_id = book.sourceKey.trim();
    }
    return {
      ...book,
      title: record.title,
      author: record.author ?? book.author,
      identifiers: Object.keys(identifiers).length > 0 ? identifiers : book.identifiers,
    };
  });
  return {
    parsed: changed ? { ...parsed, books } : parsed,
    detailsByIndex,
  };
}

/**
 * Find the existing record a parsed book should reuse, if any:
 * linked-to-this-document first, then stable companion id, then shared
 * identifiers, then an exact normalized title (+ author when both known).
 */
export function resolveExistingRecordForBook(args: {
  book: ParsedBook;
  existingRecords: readonly StoredReadingRecord[];
  linkedDocHash?: string | null;
}): StoredReadingRecord | null {
  const { book, existingRecords, linkedDocHash } = args;
  if (linkedDocHash) {
    const linked = existingRecords.find((r) => r.linked_doc_hash === linkedDocHash);
    if (linked) return linked;
  }
  const stableId = companionRecordIdForBook(book);
  const byId = existingRecords.find((r) => r.id === stableId);
  if (byId) return byId;

  // Readwise book ids: a parsed book's sourceKey/bookId identifiers match
  // a record's stored source_key/readwise_book_id/bookId values. This is
  // what re-homes incremental Untitled placeholders onto their book.
  const placeholderMatch = findExistingRecordForUntitledPlaceholder(book, existingRecords);
  if (placeholderMatch) return placeholderMatch.record;

  const byIdentifier = existingRecords.find((r) => identifiersOverlap(r.identifiers, book.identifiers));
  if (byIdentifier) return byIdentifier;

  const wantedTitle = normalizeText(book.title);
  if (!wantedTitle) return null;
  const wantedAuthor = book.author ? normalizeText(book.author) : '';
  const exact = existingRecords.filter((r) => {
    if (normalizeText(r.title) !== wantedTitle) return false;
    if (wantedAuthor && r.author) return normalizeText(r.author) === wantedAuthor;
    return true;
  });
  // Prefer an unlinked record (a companion we can adopt). A sole exact
  // title+author match is reused even when linked, so the wizard can
  // preselect its document instead of offering a competing high match.
  if (exact.length === 1) return exact[0];
  return exact.find((r) => !r.linked_doc_hash) ?? exact.find((r) => r.linked_doc_hash === linkedDocHash) ?? null;
}

/**
 * The wizard's starting choice for one book. Preselects only an
 * already-linked record's document, an existing companion record, or a
 * single high-confidence candidate. Everything else stays undecided.
 */
export function initialChoiceForBook(args: {
  book: ParsedBook;
  candidates: readonly BookCandidate[];
  existingRecords: readonly StoredReadingRecord[];
}): BookChoiceState {
  const { book, candidates, existingRecords } = args;
  const existing = resolveExistingRecordForBook({ book, existingRecords });
  if (existing) {
    if (existing.linked_doc_hash) {
      const stillThere = candidates.some((c) => c.docHash === existing.linked_doc_hash);
      if (stillThere) return { kind: 'document', docHash: existing.linked_doc_hash };
      return { kind: 'companion' };
    }
    return { kind: 'companion' };
  }
  const high = candidates.filter((c) => c.tier === 'high');
  if (high.length === 1) return { kind: 'document', docHash: high[0].docHash };
  return null;
}

const VALID_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'kindle-notebook-html',
  'kindle-clippings',
  'readwise-csv',
  'unknown',
]);

function asSourceKind(value: unknown): SourceKind | undefined {
  return typeof value === 'string' && VALID_SOURCE_KINDS.has(value) ? (value as SourceKind) : undefined;
}

function asHighlightKind(value: unknown): ParsedHighlight['kind'] {
  return value === 'note' || value === 'bookmark' ? value : 'highlight';
}

/** Map a stored imported highlight back onto the merge layer's local shape. */
export function storedHighlightToLocal(
  stored: StoredImportedHighlight,
  fallbackSourceKind: SourceKind
): LocalHighlightRecord {
  const provenanceKind = asSourceKind(
    (stored.provenance as Record<string, unknown> | null | undefined)?.sourceKind
  );
  const record: LocalHighlightRecord = {
    id: stored.id,
    sourceKind: provenanceKind ?? fallbackSourceKind,
    kind: asHighlightKind(stored.kind),
    overriddenFields: [...stored.user_edited_fields],
    sourceRemoved: stored.source_removed_at != null,
  };
  if (stored.external_key) record.externalKey = stored.external_key;
  if (stored.quote != null) record.quote = stored.quote;
  if (stored.note != null) record.note = stored.note;
  if (stored.location != null) record.location = stored.location;
  if (stored.location_start != null) record.locationStart = stored.location_start;
  if (stored.location_end != null) record.locationEnd = stored.location_end;
  if (stored.chapter != null) record.chapter = stored.chapter;
  if (stored.color != null) record.color = stored.color;
  if (stored.source_created_at != null) record.createdAt = stored.source_created_at;
  if (stored.source_updated_at != null) record.updatedAt = stored.source_updated_at;
  return record;
}

function parseSourceTimestampMs(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toStoredAlignment(alignment: QuoteAlignment | null): ImportedHighlightAlignment {
  if (!alignment) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      reasons: ['no_linked_document'],
      occurrenceCount: 0,
    };
  }
  return {
    status: alignment.status as AlignmentStatus,
    method: alignment.method,
    confidence: alignment.confidence,
    segments: alignment.segments.map((s) => ({
      block_index: s.block_index,
      start_offset: s.start_offset,
      end_offset: s.end_offset,
      text: s.text,
      normalizedText: s.normalizedText,
      method: s.method,
      confidence: s.confidence,
      quote_start: s.quote_start,
      quote_end: s.quote_end,
    })),
    alternatives: alignment.alternatives.map((alt) => ({
      segments: alt.segments.map((s) => ({
        block_index: s.block_index,
        start_offset: s.start_offset,
        end_offset: s.end_offset,
        text: s.text,
        normalizedText: s.normalizedText,
        method: s.method,
        confidence: s.confidence,
        quote_start: s.quote_start,
        quote_end: s.quote_end,
      })),
      method: alt.method,
      confidence: alt.confidence,
    })),
    reasons: [...alignment.reasons],
    occurrenceCount: alignment.occurrenceCount,
  };
}

function quoteOnlyAlignment(reason: string): ImportedHighlightAlignment {
  return {
    status: 'quote_only',
    method: 'none',
    confidence: 0,
    segments: [],
    reasons: [reason],
    occurrenceCount: 0,
  };
}

function cloneStoredAlignment(
  alignment: ImportedHighlightAlignment
): ImportedHighlightAlignment {
  return {
    ...alignment,
    segments: alignment.segments.map((s) => ({ ...s })),
    ...(alignment.alternatives
      ? {
          alternatives: alignment.alternatives.map((alt) => ({
            ...alt,
            segments: alt.segments.map((s) => ({ ...s })),
          })),
        }
      : {}),
    ...(alignment.reasons ? { reasons: [...alignment.reasons] } : {}),
  };
}

function findMergedRecord(
  records: readonly LocalHighlightRecord[],
  incoming: ParsedHighlight,
  sourceKind: SourceKind,
  recordId: string,
  existingIds: ReadonlySet<string>
): LocalHighlightRecord | null {
  // Only match records that already existed before this prepare: merge's
  // newly added records carry their own legacy deterministic id, and a
  // fresh highlight must get the record-namespaced id instead.
  const existing = records.filter((r) => existingIds.has(r.id));
  if (existing.length === 0) return null;
  const key = dedupeKey(sourceKind, incoming);
  const namespacedId = importedHighlightId(recordId, sourceKind, incoming);
  const legacyId = "imported:" + sourceKind + ":" + key;
  const byId = existing.find((r) => r.id === namespacedId || r.id === legacyId);
  if (byId) return byId;
  const fingerprint = highlightFingerprint(incoming);
  const sameSource = existing.filter((r) => r.sourceKind === sourceKind);
  const byFingerprint = (pool: readonly LocalHighlightRecord[]) =>
    pool.find(
      (r) =>
        (incoming.externalKey && r.externalKey === incoming.externalKey) ||
        highlightFingerprint(r) === fingerprint
    );
  return byFingerprint(sameSource) ?? byFingerprint(existing) ?? null;
}

function getChoice(
  choices: PrepareReadingImportOptions['choices'],
  index: number
): BookChoiceState {
  const value =
    choices instanceof Map ? choices.get(index) : (choices as readonly BookChoiceState[])[index];
  return value ?? null;
}

/**
 * Turn a parsed import + explicit choices into one atomic commit.
 * Books with no explicit choice (or an explicit skip) contribute nothing.
 */
export function prepareReadingImport(
  options: PrepareReadingImportOptions
): { input: CommitReadingImportInput; summary: ImportPreparationSummary } {
  const {
    parsed,
    choices,
    canonicalDocsByHash,
    existingRecords,
    existingHighlightsByRecordId,
    authorId,
    batchId: rawBatchId,
    sourceFileName,
    tickHlc = tickLocalHlc,
  } = options;
  const now = options.now ?? Date.now();
  const batchId = rawBatchId.trim();
  if (!batchId) throw new Error('Reading import requires a batch id.');
  const sourceKind: SourceKind = parsed.sourceKind ?? 'unknown';
  const sourceId = importSourceIdForKind(sourceKind);

  const readingRecords: ReadingRecordInput[] = [];
  const importedHighlights: ImportedHighlightInput[] = [];
  const annotationProjections: SaveAnnotationInput[] = [];
  const summary: ImportPreparationSummary = {
    booksImported: 0,
    booksSkipped: 0,
    readingRecords: 0,
    importedHighlights: 0,
    annotationsMaterialized: 0,
    highlightsPlaced: 0,
    highlightsNeedsReview: 0,
    highlightsQuoteOnly: 0,
    crossSourceDuplicatesProposed: 0,
  };

  parsed.books.forEach((book, bookIndex) => {
    const choice = getChoice(choices, bookIndex);
    if (!choice || choice.kind === 'skip') {
      summary.booksSkipped++;
      return;
    }

    const chosenDocHash = choice.kind === 'document' ? choice.docHash : null;
    const existingRecord = resolveExistingRecordForBook({
      book,
      existingRecords,
      linkedDocHash: chosenDocHash,
    });
    const recordId = existingRecord?.id ?? companionRecordIdForBook(book);
    // An explicit companion choice never unlinks a record that is already
    // linked; a document choice links (or re-points) to the chosen book.
    const linkedDocHash: string | null =
      chosenDocHash ?? existingRecord?.linked_doc_hash ?? null;
    const canonicalDoc = linkedDocHash ? canonicalDocsByHash.get(linkedDocHash) : undefined;
    // The linked document was deleted/tombstoned (storage says it is
    // unavailable) and no canonical copy was loaded: a companion re-import
    // is legitimate. Existing highlights keep their stored placements
    // below, new ones become quote-only, and no projections are emitted.
    const linkedDocumentUnavailable = Boolean(
      existingRecord &&
        existingRecord.linked_doc_hash &&
        existingRecord.linked_document_available === false &&
        linkedDocHash === existingRecord.linked_doc_hash &&
        !canonicalDoc
    );
    // A transient canonical-document read failure must never rewrite an
    // already-linked record's placements as document_unavailable/quote-only:
    // that would orphan its existing annotations and duplicate its notes.
    // Fail loudly so the UI preserves all existing state. Only the
    // confirmed-unavailable case above is exempt.
    if (
      existingRecord &&
      existingRecord.linked_doc_hash &&
      linkedDocHash &&
      !canonicalDoc &&
      !linkedDocumentUnavailable
    ) {
      throw new Error(
        `Canonical document ${linkedDocHash} for linked reading record ${existingRecord.id} is unavailable; refusing to downgrade existing highlights to quote-only.`
      );
    }

    const identifiers: Record<string, string> = {
      ...(existingRecord?.identifiers ?? {}),
      ...(book.identifiers ?? {}),
    };
    if (book.sourceKey?.trim()) {
      identifiers.source_key = book.sourceKey.trim();
      if (sourceKind === 'readwise-csv') identifiers.readwise_book_id = book.sourceKey.trim();
    }
    const sourceProgress = sourceProgressForBook(book);
    // Untitled placeholders must never overwrite a real record title (or
    // the chosen document's title) with "Untitled"; the re-homing helper
    // normally retitles them first, this guards any remaining path.
    const isPlaceholder = isUntitledPlaceholderBook(book);
    const effectiveTitle = isPlaceholder
      ? (existingRecord && existingRecord.title.trim().toLowerCase() !== 'untitled'
          ? existingRecord.title
          : (canonicalDoc?.title ?? book.title))
      : book.title;
    const effectiveAuthor = isPlaceholder
      ? (existingRecord?.author ??
        book.author ??
        (canonicalDoc && canonicalDoc.title === effectiveTitle ? canonicalDoc.author : undefined))
      : book.author;
    const recordInput: ReadingRecordInput = {
      id: recordId,
      title: effectiveTitle,
      author: effectiveAuthor ?? undefined,
      identifiers: Object.keys(identifiers).length > 0 ? identifiers : undefined,
      linked_doc_hash: linkedDocHash,
      cover_style: existingRecord?.cover_style ?? coverStyleForRecordId(recordId),
      status:
        book.progress === undefined
          ? undefined
          : book.progress >= 1
            ? 'finished'
            : book.progress > 0
              ? 'reading'
              : 'not_started',
      source_progress: sourceProgress ?? undefined,
      import_source_id: sourceId,
      created_at: existingRecord?.created_at,
      updated_at: now,
    };
    readingRecords.push(recordInput);

    const existingStoredHighlights = existingHighlightsByRecordId?.get(recordId) ?? [];
    const existingStoredById = new Map(
      existingStoredHighlights.map((stored) => [stored.id, stored])
    );
    const existingLocal = existingStoredHighlights.map((stored) =>
      storedHighlightToLocal(stored, sourceKind)
    );
    const merged = mergeImportedHighlights(existingLocal, book.highlights, {
      sourceKind,
      completeSnapshot: false,
      // Cross-source matches are proposed (and withheld) instead of added:
      // re-importing the same passage from Kindle then Readwise must not
      // duplicate the highlight or its placed annotation.
      onCrossSourceDuplicate: 'propose',
    });
    const proposedKeys = new Set(merged.proposedCrossSourceDuplicates.map((p) => p.incomingKey));
    const existingLocalIds = new Set(existingLocal.map((r) => r.id));
    const survivors = collapseSameSourceDuplicates(book.highlights, sourceKind).survivors;

    const alignmentByDedupe = new Map<string, QuoteAlignment>();
    if (canonicalDoc) {
      for (const entry of alignBookHighlights(book, canonicalDoc).entries) {
        alignmentByDedupe.set(dedupeKey(sourceKind, entry.highlight), entry.alignment);
      }
    }

    for (const incoming of survivors) {
      if (proposedKeys.has(dedupeKey(sourceKind, incoming))) {
        // The record already owns this passage from another source; keep the
        // existing highlight/annotation and report the proposal instead of
        // creating a duplicate.
        summary.crossSourceDuplicatesProposed++;
        continue;
      }
      const mergedRecord = findMergedRecord(
        merged.records,
        incoming,
        sourceKind,
        recordId,
        existingLocalIds
      );
      const highlightId =
        mergedRecord?.id ?? importedHighlightId(recordId, sourceKind, incoming);
      const effectiveQuote = mergedRecord?.quote ?? incoming.quote;
      const effectiveNote = mergedRecord?.note ?? incoming.note;

      // Deleted/unavailable linked document: an existing highlight keeps
      // its stored alignment and materialized annotation ids (source
      // fields above still update via the merge), instead of being
      // downgraded to quote-only. No stored highlight (absent/empty
      // caller map included) means nothing safe to preserve, so the
      // highlight falls through to quote-only below without throwing.
      const existingStoredHighlight = linkedDocumentUnavailable
        ? existingStoredById.get(mergedRecord?.id ?? highlightId)
        : undefined;

      let alignment: ImportedHighlightAlignment;
      if (existingStoredHighlight?.alignment) {
        alignment = cloneStoredAlignment(existingStoredHighlight.alignment);
      } else if (!linkedDocHash) {
        alignment = quoteOnlyAlignment('no_linked_document');
      } else if (!canonicalDoc) {
        alignment = quoteOnlyAlignment('document_unavailable');
      } else if (!effectiveQuote?.trim()) {
        alignment = quoteOnlyAlignment('empty_quote');
      } else if (mergedRecord && effectiveQuote === incoming.quote) {
        const fromBook = alignmentByDedupe.get(dedupeKey(sourceKind, incoming));
        alignment = fromBook
          ? toStoredAlignment(fromBook)
          : toStoredAlignment(alignQuoteToDocument(effectiveQuote, canonicalDoc));
      } else {
        alignment = toStoredAlignment(
          alignQuoteToDocument(effectiveQuote, canonicalDoc, {
            ...(incoming.chapter ? { chapter: incoming.chapter } : {}),
            ...(incoming.ordinal !== undefined ? { ordinal: incoming.ordinal } : {}),
          })
        );
      }

      const materializedIds: string[] = existingStoredHighlight
        ? [...existingStoredHighlight.materialized_annotation_ids]
        : [];
      if (
        alignment.status === 'placed' &&
        linkedDocHash &&
        canonicalDoc &&
        alignment.segments.length > 0
      ) {
        const createdAtMs =
          parseSourceTimestampMs(incoming.createdAt) ??
          parseSourceTimestampMs(mergedRecord?.createdAt) ??
          now;
        alignment.segments.forEach((segment, segmentIndex) => {
          const anchor = extractCtsAnchor(
            canonicalDoc,
            segment.block_index,
            segment.start_offset,
            segment.end_offset
          );
          if (!anchor) return;
          const annotationId = "imported:" + highlightId + ":" + segmentIndex;
          const projection: SaveAnnotationInput = {
            id: annotationId,
            doc_hash: linkedDocHash,
            group_id: PERSONAL_GROUP_ID,
            author_id: authorId,
            type: 'highlight',
            highlight_color: mapImportColor(mergedRecord?.color ?? incoming.color),
            anchor,
            // The reader's note rides on the first segment only, so a
            // multi-block highlight does not repeat it in the notebook.
            body_text: segmentIndex === 0 && effectiveNote?.trim() ? effectiveNote : undefined,
            created_at: createdAtMs,
            updated_at: createdAtMs,
            hlc: tickHlc(now),
            sync_status: 'local',
            local_doc_hash: linkedDocHash,
            local_block_index: anchor.block_index,
            local_start_offset: anchor.start_offset,
            local_end_offset: anchor.end_offset,
            resolution_status: segment.method === 'fuzzy' ? 'fuzzy' : 'exact',
          };
          annotationProjections.push(projection);
          materializedIds.push(annotationId);
        });
        if (materializedIds.length === 0) {
          alignment = quoteOnlyAlignment('anchor_unavailable');
        }
      }

      if (alignment.status === 'placed') summary.highlightsPlaced++;
      else if (alignment.status === 'needs_review') summary.highlightsNeedsReview++;
      else summary.highlightsQuoteOnly++;

      importedHighlights.push({
        id: highlightId,
        record_id: recordId,
        import_source_id: sourceId,
        batch_id: batchId,
        external_key: incoming.externalKey ?? mergedRecord?.externalKey ?? null,
        dedupe_key: dedupeKey(sourceKind, incoming),
        kind: mergedRecord?.kind ?? incoming.kind,
        quote: effectiveQuote ?? null,
        note: effectiveNote ?? null,
        location: mergedRecord?.location ?? incoming.location ?? null,
        location_start: mergedRecord?.locationStart ?? incoming.locationStart ?? null,
        location_end: mergedRecord?.locationEnd ?? incoming.locationEnd ?? null,
        page: incoming.page ?? null,
        chapter: mergedRecord?.chapter ?? incoming.chapter ?? null,
        color: mergedRecord?.color ?? incoming.color ?? null,
        source_created_at: incoming.createdAt ?? mergedRecord?.createdAt ?? null,
        source_updated_at:
          incoming.updatedAt ?? mergedRecord?.updatedAt ?? incoming.createdAt ?? null,
        provenance: {
          sourceKind,
          batchId,
          ...(sourceFileName ? { fileName: sourceFileName } : {}),
          bookTitle: effectiveTitle,
          ...(effectiveAuthor ? { bookAuthor: effectiveAuthor } : {}),
          ...(book.sourceKey ? { sourceKey: book.sourceKey } : {}),
        },
        alignment,
        materialized_annotation_ids: materializedIds,
        pinned_placement: false,
        user_edited_fields: [...(mergedRecord?.overriddenFields ?? [])],
        source_removed: false,
        created_at:
          parseSourceTimestampMs(incoming.createdAt) ??
          parseSourceTimestampMs(mergedRecord?.createdAt) ??
          now,
        updated_at: now,
      });
    }
    summary.booksImported++;
  });

  summary.readingRecords = readingRecords.length;
  summary.importedHighlights = importedHighlights.length;
  summary.annotationsMaterialized = annotationProjections.length;

  const input: CommitReadingImportInput = {
    batch_id: batchId,
    source:
      summary.booksImported > 0
        ? {
            id: sourceId,
            kind: sourceKind,
            label: sourceLabelForKind(sourceKind),
            metadata: {
              fileName: sourceFileName ?? null,
              exportedAt: parsed.exportedAt ?? null,
              capabilities: ADAPTER_CAPABILITIES[sourceKind] ?? null,
            },
            created_at: now,
            updated_at: now,
          }
        : null,
    summary: {
      source_kind: sourceKind,
      books_imported: summary.booksImported,
      books_skipped: summary.booksSkipped,
      highlights_placed: summary.highlightsPlaced,
      highlights_needs_review: summary.highlightsNeedsReview,
      highlights_quote_only: summary.highlightsQuoteOnly,
      cross_source_duplicates_proposed: summary.crossSourceDuplicatesProposed,
    },
    reading_records: readingRecords,
    imported_highlights: importedHighlights,
    annotation_projections: annotationProjections,
    now,
  };
  return { input, summary };
}
/** Map one stored imported highlight back to the parser's neutral shape. */
export function storedHighlightToParsedHighlight(
  stored: StoredImportedHighlight
): ParsedHighlight {
  const highlight: ParsedHighlight = { kind: asHighlightKind(stored.kind) };
  if (stored.external_key) highlight.externalKey = stored.external_key;
  if (stored.quote != null) highlight.quote = stored.quote;
  if (stored.note != null) highlight.note = stored.note;
  if (stored.location != null) highlight.location = stored.location;
  if (stored.location_start != null) highlight.locationStart = stored.location_start;
  if (stored.location_end != null) highlight.locationEnd = stored.location_end;
  if (stored.page != null) highlight.page = stored.page;
  if (stored.chapter != null) highlight.chapter = stored.chapter;
  if (stored.color != null) highlight.color = stored.color;
  if (stored.source_created_at != null) highlight.createdAt = stored.source_created_at;
  if (stored.source_updated_at != null) highlight.updatedAt = stored.source_updated_at;
  return highlight;
}

export interface LinkAlignmentSummary {
  highlightsUpdated: number;
  /** Highlights placed by this batch that had no materialized annotation before. */
  newlyPlaced: number;
  placed: number;
  needsReview: number;
  quoteOnly: number;
  projections: number;
}

export interface PrepareLinkAlignmentOptions {
  /** The reading record, already linked to `canonicalDoc.cts_hash`. */
  record: StoredReadingRecord;
  canonicalDoc: CanonicalDocument;
  highlights: readonly StoredImportedHighlight[];
  authorId: string;
  batchId: string;
  now?: number;
  tickHlc?: (nowMs: number) => string;
}

/**
 * Re-align a companion record's stored highlights against a newly linked
 * document, in place. User-edited quote/note values (the stored fields,
 * including `user_edited_fields`) and pinned placements are preserved;
 * already-materialized segments keep their annotations and produce no new
 * projections. The result is one commit batch whose undo restores the
 * pre-link highlights/projections without touching the link itself (the
 * record row in the batch carries the same linked hash before and after).
 */
export function prepareLinkAlignment(
  options: PrepareLinkAlignmentOptions
): { input: CommitReadingImportInput; summary: LinkAlignmentSummary } {
  const { record, canonicalDoc, highlights, authorId, tickHlc = tickLocalHlc } = options;
  const now = options.now ?? Date.now();
  const batchId = options.batchId.trim();
  if (!batchId) throw new Error('Link alignment requires a batch id.');
  const docHash = canonicalDoc.cts_hash;
  if (record.linked_doc_hash && record.linked_doc_hash !== docHash) {
    throw new Error('Reading record is linked to a different document.');
  }

  const book: ParsedBook = {
    title: record.title,
    ...(record.author ? { author: record.author } : {}),
    highlights: highlights.map(storedHighlightToParsedHighlight),
  };
  const alignmentResult = alignBookHighlights(book, canonicalDoc);
  const entryByIndex = new Map(alignmentResult.entries.map((e) => [e.index, e.alignment]));

  const importedHighlights: ImportedHighlightInput[] = [];
  const annotationProjections: SaveAnnotationInput[] = [];
  const summary: LinkAlignmentSummary = {
    highlightsUpdated: 0,
    newlyPlaced: 0,
    placed: 0,
    needsReview: 0,
    quoteOnly: 0,
    projections: 0,
  };

  highlights.forEach((stored, index) => {
    if (stored.pinned_placement) {
      // A pinned placement is the reader's: never move or re-place it.
      const status = stored.alignment?.status;
      if (status === 'placed') summary.placed++;
      else if (status === 'needs_review') summary.needsReview++;
      else summary.quoteOnly++;
      return;
    }

    let alignment = toStoredAlignment(entryByIndex.get(index) ?? null);
    const materializedIds: string[] = [];
    const newProjections: SaveAnnotationInput[] = [];

    if (alignment.status === 'placed' && alignment.segments.length > 0) {
      const existingIds = new Set(stored.materialized_annotation_ids);
      const existingSegments = stored.alignment?.segments ?? [];
      alignment.segments.forEach((segment, segmentIndex) => {
        const annotationId = `imported:${stored.id}:${segmentIndex}`;
        const previous = existingSegments[segmentIndex];
        const alreadyPlaced =
          stored.alignment?.status === 'placed' &&
          existingIds.has(annotationId) &&
          previous?.block_index === segment.block_index &&
          previous?.start_offset === segment.start_offset &&
          previous?.end_offset === segment.end_offset;
        if (alreadyPlaced) {
          materializedIds.push(annotationId);
          return;
        }
        const anchor = extractCtsAnchor(
          canonicalDoc,
          segment.block_index,
          segment.start_offset,
          segment.end_offset
        );
        if (!anchor) return;
        const createdAtMs =
          parseSourceTimestampMs(stored.source_created_at) ?? stored.created_at ?? now;
        newProjections.push({
          id: annotationId,
          doc_hash: docHash,
          group_id: PERSONAL_GROUP_ID,
          author_id: authorId,
          type: 'highlight',
          highlight_color: mapImportColor(stored.color),
          anchor,
          body_text:
            segmentIndex === 0 && stored.note?.trim() ? stored.note : undefined,
          created_at: createdAtMs,
          updated_at: createdAtMs,
          hlc: tickHlc(now),
          sync_status: 'local',
          local_doc_hash: docHash,
          local_block_index: anchor.block_index,
          local_start_offset: anchor.start_offset,
          local_end_offset: anchor.end_offset,
          resolution_status: segment.method === 'fuzzy' ? 'fuzzy' : 'exact',
        });
        materializedIds.push(annotationId);
      });
      if (materializedIds.length === 0) {
        alignment = quoteOnlyAlignment('anchor_unavailable');
      }
    }

    if (alignment.status === 'placed') summary.placed++;
    else if (alignment.status === 'needs_review') summary.needsReview++;
    else summary.quoteOnly++;

    const unchanged =
      JSON.stringify(alignment) === JSON.stringify(stored.alignment ?? null) &&
      JSON.stringify(materializedIds) === JSON.stringify(stored.materialized_annotation_ids);
    if (unchanged && newProjections.length === 0) return;

    if (alignment.status === 'placed' && stored.materialized_annotation_ids.length === 0) {
      summary.newlyPlaced++;
    }
    annotationProjections.push(...newProjections);
    importedHighlights.push({
      id: stored.id,
      record_id: record.id,
      import_source_id: stored.import_source_id,
      batch_id: batchId,
      external_key: stored.external_key,
      dedupe_key: stored.dedupe_key,
      kind: stored.kind,
      quote: stored.quote,
      note: stored.note,
      location: stored.location,
      location_start: stored.location_start,
      location_end: stored.location_end,
      page: stored.page,
      chapter: stored.chapter,
      color: stored.color,
      source_created_at: stored.source_created_at,
      source_updated_at: stored.source_updated_at,
      provenance: stored.provenance,
      alignment,
      materialized_annotation_ids: materializedIds,
      pinned_placement: false,
      user_edited_fields: [...stored.user_edited_fields],
      source_removed: stored.source_removed_at != null,
      created_at: stored.created_at,
      updated_at: now,
    });
  });

  summary.highlightsUpdated = importedHighlights.length;
  summary.projections = annotationProjections.length;

  return {
    input: {
      batch_id: batchId,
      source: null,
      summary: {
        link_alignment: true,
        highlights_placed: summary.placed,
        highlights_needs_review: summary.needsReview,
        highlights_quote_only: summary.quoteOnly,
      },
      reading_records: [
        { id: record.id, linked_doc_hash: docHash, updated_at: now },
      ],
      imported_highlights: importedHighlights,
      annotation_projections: annotationProjections,
      now,
    },
    summary,
  };
}

/** Prefix marking synthetic notebook entries built from unanchored imported highlights. */
export const IMPORTED_SYNTHETIC_PREFIX = 'imported-highlight:';

export function isImportedSyntheticId(id: string): boolean {
  return id.startsWith(IMPORTED_SYNTHETIC_PREFIX);
}

/**
 * Imported highlights not represented by any annotation in
 * `representedAnnotationIds` (typically the book notebook's rows). A
 * highlight counts as represented only when at least one of its
 * materialized annotations is present, so placed highlights never
 * double-list next to their annotations.
 */
export function unrepresentedImportedHighlights(
  highlights: readonly StoredImportedHighlight[],
  representedAnnotationIds: ReadonlySet<string> | Iterable<string>
): StoredImportedHighlight[] {
  const represented =
    representedAnnotationIds instanceof Set
      ? representedAnnotationIds
      : new Set(representedAnnotationIds);
  if (!Array.isArray(highlights)) return [];
  return highlights.filter(
    (h) => !h.materialized_annotation_ids.some((id: string) => represented.has(id))
  );
}

/**
 * Render one unanchored imported highlight as a read-only notebook entry.
 * It participates in the normal filters/grouping/export (block -1 groups
 * under "Other"), but carries no page position to open or delete.
 */
export function importedHighlightToSyntheticAnnotation(
  highlight: StoredImportedHighlight,
  docHash: string,
  authorId: string
): VisibleAnnotation {
  const quote = highlight.quote?.trim() ? highlight.quote : '';
  const note = highlight.note?.trim() ? highlight.note : undefined;
  const bookmarkLabel = highlight.location?.trim() ? highlight.location : 'Bookmark';
  const exact = quote || (highlight.kind === 'bookmark' ? bookmarkLabel : '');
  return {
    id: IMPORTED_SYNTHETIC_PREFIX + highlight.id,
    doc_hash: docHash,
    group_id: PERSONAL_GROUP_ID,
    author_id: authorId,
    type: quote ? 'highlight' : 'comment',
    highlight_color: mapImportColor(highlight.color),
    anchor: {
      source_cts_hash: docHash,
      block_index: -1,
      start_offset: 0,
      end_offset: 0,
      relative_progress: 0,
      exact,
      prefix: '',
      suffix: '',
    },
    body_text: note ?? (!quote && highlight.kind === 'bookmark' ? bookmarkLabel : undefined),
    created_at: parseSourceTimestampMs(highlight.source_created_at) ?? highlight.created_at,
    sync_status: 'local',
    local_doc_hash: docHash,
    local_block_index: -1,
    local_start_offset: 0,
    local_end_offset: 0,
    resolution_status: 'orphaned',
  };
}