/**
 * Builds the personal recall corpus: the reader's own imported
 * highlights/captures and native margin annotations, mapped to core
 * `RecallItem`s with a locator payload so a search result can open the
 * right place (book block, companion notebook, or All Notes).
 *
 * Privacy rule (deterministic): imported material is the reader's own
 * local storage by construction. Native annotations are included only
 * when they are the reader's own — author in `viewerIds` (current user
 * plus remembered own ids, mirroring AllNotes), or any `reader-*` author
 * in the personal margin group (nothing syncs into that group, so any
 * reader id there is this device's). Other people's circle annotations
 * are skipped. Deleted/tombstoned/hidden items are skipped as well.
 *
 * Dedupe rule: a native annotation whose id is listed in an imported
 * highlight's `materialized_annotation_ids` is the materialized
 * projection of that highlight and is skipped (the imported entry is
 * the canonical copy). Otherwise an annotation is skipped when an
 * imported entry for the same book has the same normalized
 * (text, note). Synthetic `imported-highlight:` notebook ids are
 * projections in UI form and are always skipped here.
 */

import { passageText } from '../core/passage';
import { normalizeText } from '../core/textNormalize';
import { dedupeRecallItems } from '../core/recall/rank';
import type { RecallItem, RecallItemKind } from '../core/recall/types';
import {
  PERSONAL_GROUP_ID,
  type NotebookAnnotation,
  type StoredDocumentWithProgress,
  type StoredImportedHighlight,
  type StoredReadingRecord,
  type VisibleAnnotation,
} from '../workers/rpcTypes';
import { IMPORTED_SYNTHETIC_PREFIX } from './readingImportFlow';
import { UNSORTED_RECORD_ID, UNSORTED_RECORD_TITLE } from './captureFlow';

export interface RecallLocator {
  source: 'imported-highlight' | 'annotation';
  recordId?: string;
  highlightId?: string;
  annotationId?: string;
  /** Book hash to open, when the reader holds the book in Marge. */
  docHash?: string;
  blockIndex?: number;
  chapter?: string;
  location?: string;
  alignmentStatus?: string | null;
  sourceRemoved?: boolean;
  /** Raw import source kind from the record id (`kindle-clippings`, `capture-text`, …). */
  sourceKind?: string | null;
  materializedAnnotationIds?: string[];
}

export interface RecallCorpusEntry {
  item: RecallItem;
  locator: RecallLocator;
}

export interface RecallClientLike {
  listAllNotes?: (input: { viewer_ids: string[]; debrief?: boolean }) => Promise<NotebookAnnotation[]>;
  listReadingRecords?: (input?: { include_deleted?: boolean }) => Promise<StoredReadingRecord[]>;
  listImportedHighlights?: (recordId: string) => Promise<StoredImportedHighlight[]>;
}

export interface BuildRecallCorpusInput {
  records: readonly StoredReadingRecord[];
  highlightsByRecord: Readonly<Record<string, readonly StoredImportedHighlight[]>>;
  annotations: readonly VisibleAnnotation[];
  documents?: readonly StoredDocumentWithProgress[];
  /** Current user plus remembered own ids; own-author filter for native annotations. */
  viewerIds: readonly string[];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseTimeMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function trimmed(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

/** Import source kind encoded in a record id, mirroring CompanionBooks.sourceKindOfRecord. */
export function recallSourceKindOfRecord(record: StoredReadingRecord): string | null {
  const fromId = record.import_source_id?.replace(/^import-source:/, '');
  return fromId && fromId !== record.import_source_id ? fromId : null;
}

function isSuppressedRecord(record: StoredReadingRecord): boolean {
  return finiteNumber(record.deleted_at) !== undefined;
}

/**
 * Companion items are imported highlights for a book Marge does not hold
 * as an available document (the shelf's "companion" books). Unsorted
 * captures are the reader's own hand-made captures, never companion.
 */
export function isCompanionRecord(
  record: StoredReadingRecord,
  documents?: readonly StoredDocumentWithProgress[]
): boolean {
  if (record.id === UNSORTED_RECORD_ID) return false;
  if (!record.linked_doc_hash) return true;
  if (record.linked_document_available === false) return true;
  if (documents && !documents.some((d) => d.cts_hash === record.linked_doc_hash)) return true;
  return false;
}

export function importedHighlightToRecallEntry(
  record: StoredReadingRecord,
  highlight: StoredImportedHighlight,
  documents?: readonly StoredDocumentWithProgress[]
): RecallCorpusEntry | null {
  if (isSuppressedRecord(record)) return null;
  const quote = trimmed(highlight.quote);
  const note = trimmed(highlight.note);
  // Empty passages carry nothing to search or revisit (bookmark-only rows
  // included); quote-only / needs-review / source-removed rows with text count.
  if (quote === '' && note === '') return null;

  const sourceKind = recallSourceKindOfRecord(record);
  const isCapture =
    record.id === UNSORTED_RECORD_ID || (sourceKind?.startsWith('capture-') ?? false);
  let kind: RecallItemKind;
  let text: string;
  let itemNote: string | undefined;
  if (quote !== '') {
    text = quote;
    itemNote = note !== '' ? note : undefined;
    kind = isCapture ? 'capture' : highlight.kind === 'note' ? 'note' : 'highlight';
  } else {
    text = note;
    kind = isCapture ? 'capture' : 'note';
  }

  const segments = highlight.alignment?.segments ?? [];
  const firstSegment = segments.find((s) => finiteNumber(s.block_index) !== undefined);
  const chapter = trimmed(highlight.chapter) || undefined;
  const locationParts = [trimmed(highlight.location), highlight.page ? `p. ${trimmed(highlight.page)}` : '']
    .filter((p) => p !== '');
  const location = locationParts.length > 0 ? locationParts.join(' · ') : undefined;
  const isUnsorted = record.id === UNSORTED_RECORD_ID;
  const bookTitle = isUnsorted ? UNSORTED_RECORD_TITLE : record.title;
  const companion = isCompanionRecord(record, documents);

  const item: RecallItem = {
    id: `imported:${highlight.id}`,
    kind,
    ...(record.linked_doc_hash ? { bookId: record.linked_doc_hash } : {}),
    bookTitle,
    ...(chapter ? { chapter } : {}),
    ...(location ? { location } : {}),
    text,
    ...(itemNote ? { note: itemNote } : {}),
    createdAt:
      parseTimeMs(highlight.source_created_at) ??
      finiteNumber(highlight.created_at) ??
      finiteNumber(record.created_at) ??
      0,
    ...(finiteNumber(highlight.updated_at) !== undefined
      ? { updatedAt: finiteNumber(highlight.updated_at) }
      : {}),
    visibility: 'private',
    ...(companion ? { companion: true } : {}),
  };

  return {
    item,
    locator: {
      source: 'imported-highlight',
      recordId: record.id,
      highlightId: highlight.id,
      ...(record.linked_doc_hash ? { docHash: record.linked_doc_hash } : {}),
      ...(firstSegment ? { blockIndex: firstSegment.block_index } : {}),
      ...(chapter ? { chapter } : {}),
      ...(location ? { location } : {}),
      alignmentStatus: highlight.alignment?.status ?? null,
      sourceRemoved: highlight.source_removed_at != null,
      sourceKind,
      materializedAnnotationIds: [...highlight.materialized_annotation_ids],
    },
  };
}

interface SuppressedLike {
  deleted?: unknown;
  tombstoned?: unknown;
  hidden?: unknown;
  visibility?: unknown;
}

function isOwnAnnotation(
  annotation: VisibleAnnotation,
  viewerIds: readonly string[]
): boolean {
  if (viewerIds.includes(annotation.author_id)) return true;
  // Nothing syncs into the personal margin, so any reader id there is
  // this device's own (mirrors isOwnAnnotation in useAnnotationUndo).
  return (
    annotation.group_id === PERSONAL_GROUP_ID && annotation.author_id.startsWith('reader-')
  );
}

export function annotationToRecallEntry(
  annotation: VisibleAnnotation,
  options: { viewerIds: readonly string[]; documents?: readonly StoredDocumentWithProgress[] }
): RecallCorpusEntry | null {
  if (annotation.id.startsWith(IMPORTED_SYNTHETIC_PREFIX)) return null;
  const extra = annotation as VisibleAnnotation & SuppressedLike;
  if (extra.deleted === true || extra.tombstoned === true || extra.hidden === true) return null;
  if (extra.visibility === 'hidden') return null;
  if (!isOwnAnnotation(annotation, options.viewerIds)) return null;

  const exact = trimmed(annotation.anchor && passageText(annotation));
  const body = trimmed(annotation.body_text);
  const transcript = trimmed(annotation.transcript_text);
  let kind: RecallItemKind;
  let text: string;
  let note: string | undefined;
  if (annotation.type === 'voice') {
    kind = 'transcript';
    text = transcript || body || exact;
    note = body !== '' && body !== text ? body : undefined;
  } else if (annotation.type === 'highlight') {
    kind = 'highlight';
    text = exact || body || transcript;
    note = body !== '' && body !== text ? body : undefined;
  } else if (annotation.type === 'comment') {
    kind = 'note';
    text = body || exact || transcript;
    note = exact !== '' && exact !== text ? exact : undefined;
  } else {
    kind = 'note';
    text = body || transcript || exact;
    note = exact !== '' && exact !== text ? exact : undefined;
  }
  if (text.trim() === '' && (note?.trim() ?? '') === '') return null;
  if (text.trim() === '') {
    text = note ?? '';
    note = undefined;
  }

  const docHash = annotation.local_doc_hash || annotation.doc_hash || annotation.anchor?.source_cts_hash;
  const docTitle =
    (annotation as NotebookAnnotation).doc_title ??
    options.documents?.find((d) => d.cts_hash === docHash)?.title;
  const blockIndex = finiteNumber(annotation.local_block_index) ?? finiteNumber(annotation.anchor?.block_index);

  const item: RecallItem = {
    id: `note:${annotation.id}`,
    kind,
    ...(docHash ? { bookId: docHash } : {}),
    ...(docTitle ? { bookTitle: docTitle } : {}),
    text,
    ...(note ? { note } : {}),
    createdAt: finiteNumber(annotation.created_at) ?? 0,
    ...(finiteNumber(annotation.updated_at) !== undefined
      ? { updatedAt: finiteNumber(annotation.updated_at) }
      : {}),
    visibility: 'private',
  };

  return {
    item,
    locator: {
      source: 'annotation',
      annotationId: annotation.id,
      ...(docHash ? { docHash } : {}),
      ...(blockIndex !== undefined && blockIndex >= 0 ? { blockIndex } : {}),
    },
  };
}

function dedupeKey(item: RecallItem): string {
  return [
    item.bookId ?? item.bookTitle ?? '',
    normalizeText(item.text),
    normalizeText(item.note ?? ''),
  ].join('\u0000');
}

/** Pure corpus assembly. Deterministic: entries sorted by item id. */
export function buildRecallCorpus(input: BuildRecallCorpusInput): RecallCorpusEntry[] {
  const imported: RecallCorpusEntry[] = [];
  const materializedIds = new Set<string>();
  for (const record of input.records) {
    if (isSuppressedRecord(record)) continue;
    for (const highlight of input.highlightsByRecord[record.id] ?? []) {
      for (const annId of highlight.materialized_annotation_ids ?? []) materializedIds.add(annId);
      const entry = importedHighlightToRecallEntry(record, highlight, input.documents);
      if (entry) imported.push(entry);
    }
  }

  const importedKeys = new Set(imported.map((e) => dedupeKey(e.item)));
  const entries: RecallCorpusEntry[] = [...imported];
  const seenAnnotationIds = new Set<string>();
  for (const annotation of input.annotations) {
    if (materializedIds.has(annotation.id)) continue;
    if (seenAnnotationIds.has(annotation.id)) continue;
    seenAnnotationIds.add(annotation.id);
    const entry = annotationToRecallEntry(annotation, {
      viewerIds: input.viewerIds,
      documents: input.documents,
    });
    if (!entry) continue;
    if (importedKeys.has(dedupeKey(entry.item))) continue;
    entries.push(entry);
  }

  // Canonical id dedupe (core rule), then stable sort by id.
  const items = dedupeRecallItems(entries.map((e) => e.item));
  const itemIds = new Set(items.map((i) => i.id));
  return entries
    .filter((e) => itemIds.has(e.item.id))
    .sort((a, b) => (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
}

export function recallItemsFromCorpus(entries: readonly RecallCorpusEntry[]): RecallItem[] {
  return entries.map((e) => e.item);
}

/**
 * Best-effort corpus load from storage. Every source is shape-guarded and
 * failures degrade to the sources that did load — recall must never
 * hard-fail because one store is unavailable.
 */
export async function loadRecallCorpusEntries(deps: {
  client: RecallClientLike;
  documents: readonly StoredDocumentWithProgress[];
  viewerIds: readonly string[];
}): Promise<RecallCorpusEntry[]> {
  const { client, documents, viewerIds } = deps;
  let annotations: NotebookAnnotation[] = [];
  try {
    if (typeof client.listAllNotes === 'function') {
      const rows = await client.listAllNotes({ viewer_ids: [...viewerIds] });
      annotations = Array.isArray(rows) ? rows : [];
    }
  } catch {
    annotations = [];
  }

  let records: StoredReadingRecord[] = [];
  try {
    if (typeof client.listReadingRecords === 'function') {
      const rows = await client.listReadingRecords({});
      records = Array.isArray(rows) ? rows.filter(Boolean) : [];
    }
  } catch {
    records = [];
  }

  const highlightsByRecord: Record<string, StoredImportedHighlight[]> = {};
  if (typeof client.listImportedHighlights === 'function' && records.length > 0) {
    const perRecord = await Promise.allSettled(
      records.map((r) => client.listImportedHighlights!(r.id))
    );
    records.forEach((record, i) => {
      const outcome = perRecord[i];
      highlightsByRecord[record.id] =
        outcome.status === 'fulfilled' && Array.isArray(outcome.value) ? outcome.value : [];
    });
  }

  return buildRecallCorpus({ records, highlightsByRecord, annotations, documents, viewerIds });
}