/**
 * Capture Anywhere — save + matching preparation for the UI layer.
 *
 * Turns one finalized capture (voice transcript, typed quote, or a shared
 * snippet) into a single atomic CommitReadingImportInput:
 * - a linked book target aligns the quote against its canonical document
 *   and materializes placed segments as personal-group annotations, so
 *   the book notebook / All Notes show it on the page;
 * - companion and Unsorted captures stay quote-only (no projections,
 *   no linked document) and surface through the imported-highlights
 *   aggregation instead;
 * - the captureId is the idempotency key: highlight id, dedupe key and
 *   projection ids all derive from it, so a retry after an ambiguous
 *   failure upserts the same row instead of duplicating it.
 *
 * Matching never picks a book on the reader's behalf: candidates are
 * reported with their alignment evidence and the caller decides.
 * Source progress is never written here, and reading-position tables
 * are never touched.
 */

import {
  alignQuoteToDocument,
  type QuoteAlignment,
} from '../core/readingImport';
import {
  MAX_CAPTURE_ID_CHARS,
  MAX_INBOX_TITLE_CHARS,
  MAX_NOTE_CHARS,
  MAX_QUOTE_CHARS,
  normalizeInboxUrl,
  repairCapturedText,
  sanitizeSharedText,
  type CaptureMatch,
} from '../core/capture';
import { tickLocalHlc } from '../core/hlc';
import type { CanonicalDocument, HighlightColor } from '../core/types';
import {
  PERSONAL_GROUP_ID,
  type CommitReadingImportInput,
  type ImportedHighlightAlignment,
  type ImportedHighlightInput,
  type ReadingRecordInput,
  type SaveAnnotationInput,
  type StoredImportedHighlight,
  type StoredReadingRecord,
  type StoredDocumentWithProgress,
} from '../workers/rpcTypes';
import { coverStyleForRecordId } from './readingImportFlow';
import { extractCtsAnchor } from './readerHelpers';

export type CaptureUiMode = 'voice' | 'text' | 'share';

export const UNSORTED_RECORD_ID = 'reading:unsorted';
export const UNSORTED_RECORD_TITLE = 'Unsorted captures';

export function isUnsortedRecordId(id: string | null | undefined): boolean {
  return id === UNSORTED_RECORD_ID;
}

export function isUnsortedRecord(
  record: Pick<StoredReadingRecord, 'id'> | null | undefined
): boolean {
  return Boolean(record && record.id === UNSORTED_RECORD_ID);
}

export function captureSourceKind(mode: CaptureUiMode): string {
  return `capture-${mode}`;
}

export function captureSourceId(mode: CaptureUiMode): string {
  return `import-source:capture-${mode}`;
}

export function captureSourceLabel(mode: CaptureUiMode): string {
  switch (mode) {
    case 'voice':
      return 'Voice capture';
    case 'share':
      return 'Shared to Marge';
    default:
      return 'Typed capture';
  }
}

/** Highlight row id for a capture: the captureId, namespaced. */
export function captureHighlightId(captureId: string): string {
  return `capture:${captureId.trim()}`;
}

/** Dedupe key within the target record; stable per captureId. */
export function captureDedupeKey(captureId: string): string {
  return `capture:${captureId.trim()}`;
}

/**
 * Reading-record id synthesized for a plain shelf document that has no
 * reading record yet (a book added as an EPUB, never linked to an
 * import). Saving a placed capture creates this record in the same
 * batch, so ordinary books can receive captures too.
 */
export function documentCaptureRecordId(docHash: string): string {
  return 'reading:doc:' + docHash;
}

export function isDocumentCaptureRecordId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith('reading:doc:');
}

export function syntheticRecordForDocument(doc: StoredDocumentWithProgress): StoredReadingRecord {
  const id = documentCaptureRecordId(doc.cts_hash);
  return {
    id,
    title: doc.title?.trim() ? doc.title : 'Untitled book',
    author: doc.author ?? null,
    identifiers: null,
    linked_doc_hash: doc.cts_hash,
    cover_asset_id: doc.cover_asset_id ?? null,
    cover_style: coverStyleForRecordId(id),
    status: 'reading',
    source_progress: null,
    import_source_id: null,
    created_at: doc.created_at ?? 0,
    updated_at: doc.created_at ?? 0,
    hlc: null,
    deleted_at: null,
    highlight_count: 0,
    placed_highlight_count: 0,
    linked_document_title: doc.title ?? null,
    linked_document_available: true,
  };
}

/** Annotation projection id for one placed segment of a capture. */
export function captureProjectionId(captureId: string, segmentIndex: number): string {
  return `capture:${captureId.trim()}:${segmentIndex}`;
}

/**
 * Deterministic import batch id for a capture. Since it derives from the
 * stable captureId, every save attempt for the same capture — including
 * an ambiguous-failure retry or a retry after restoring the persisted
 * draft — commits under the same batch id. A duplicate acknowledgement
 * stays idempotent and Undo reverts the rows from the attempt that
 * actually landed.
 */
export function captureImportBatchId(captureId: string): string {
  const id = typeof captureId === 'string' ? captureId.trim() : '';
  if (!id) throw new TypeError('captureId must be a non-empty string');
  return `capture-batch:${id}`;
}

export interface FinalizedCapture {
  captureId: string;
  mode: CaptureUiMode;
  quote: string;
  note?: string | null;
  /** Reading record id chosen by the reader; null/unsorted means Unsorted. */
  targetRecordId?: string | null;
  sourceUrl?: string | null;
  sourceTitle?: string | null;
  provider?: string | null;
  color?: HighlightColor;
}

export interface PrepareCaptureOptions {
  capture: FinalizedCapture;
  /** The chosen reading record when known (required for a real book target). */
  targetRecord?: StoredReadingRecord | null;
  /** Canonical document for the target's linked book, when loaded. */
  canonicalDoc?: CanonicalDocument | null;
  /**
   * Create the target record in this batch (a synthesized record for a
   * plain shelf document). Existing records are patch-only instead.
   */
  createTargetRecord?: boolean;
  /** Existing highlights for the target record, for early dedupe checks. */
  existingHighlights?: readonly StoredImportedHighlight[];
  authorId: string;
  /**
   * Batch id for this commit; use captureImportBatchId(captureId) so
   * retries of the same capture reuse one batch id (undo stays valid).
   */
  batchId: string;
  now?: number;
  tickHlc?: (nowMs: number) => string;
}

export interface PreparedCapture {
  input: CommitReadingImportInput;
  recordId: string;
  highlightId: string;
  dedupeKey: string;
  alignmentStatus: ImportedHighlightAlignment['status'];
  materializedAnnotationIds: string[];
  quote: string;
  note: string;
}

function validateCaptureId(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TypeError('captureId must be a non-empty string');
  }
  const id = raw.trim();
  if (id.length > MAX_CAPTURE_ID_CHARS) {
    throw new RangeError(`captureId exceeds ${MAX_CAPTURE_ID_CHARS} characters`);
  }
  return id;
}

function sanitizedSourceUrl(raw: string | null | undefined): string | null {
  const result = normalizeInboxUrl(raw ?? null);
  return result.ok ? result.url : null;
}

function sanitizedSourceTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const clean = sanitizeSharedText(raw).slice(0, MAX_INBOX_TITLE_CHARS).trim();
  return clean.length > 0 ? clean : null;
}

function toStoredAlignment(alignment: QuoteAlignment | null, reason?: string): ImportedHighlightAlignment {
  if (!alignment) {
    return {
      status: 'quote_only',
      method: 'none',
      confidence: 0,
      segments: [],
      reasons: [reason ?? 'no_linked_document'],
      occurrenceCount: 0,
    };
  }
  return {
    status: alignment.status,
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

/**
 * Turn one finalized capture into an atomic commit batch.
 *
 * Throws on an empty capture (no quote and no note), oversized text, a
 * missing author for a placed projection, or a real book target given
 * by id alone without its record (the storage layer would reject a
 * highlight whose record does not exist; failing here keeps the draft
 * intact for a retry). An existing highlight with the same identity on
 * a *different* record also throws — a capture cannot move books.
 */
export function prepareCaptureCommit(options: PrepareCaptureOptions): PreparedCapture {
  const { capture, authorId, tickHlc = tickLocalHlc } = options;
  const now = options.now ?? Date.now();
  const batchId = options.batchId.trim();
  if (!batchId) throw new Error('Capture save requires a batch id.');
  if (!capture || (capture.mode !== 'voice' && capture.mode !== 'text' && capture.mode !== 'share')) {
    throw new TypeError('Capture mode must be voice, text, or share.');
  }
  const captureId = validateCaptureId(capture.captureId);
  const quote = repairCapturedText(typeof capture.quote === 'string' ? capture.quote : '');
  const note = repairCapturedText(typeof capture.note === 'string' ? capture.note : '');
  if (quote.length > MAX_QUOTE_CHARS) {
    throw new RangeError(`Quote exceeds ${MAX_QUOTE_CHARS} characters`);
  }
  if (note.length > MAX_NOTE_CHARS) {
    throw new RangeError(`Note exceeds ${MAX_NOTE_CHARS} characters`);
  }
  if (!quote && !note) {
    throw new Error('A capture needs a quote or a note.');
  }

  const targetRecord = options.targetRecord ?? null;
  const requestedId = capture.targetRecordId?.trim() ? capture.targetRecordId.trim() : null;
  if (targetRecord && requestedId && targetRecord.id !== requestedId) {
    throw new Error('Capture target record does not match the chosen book.');
  }
  const recordId = targetRecord?.id ?? requestedId ?? UNSORTED_RECORD_ID;
  const isUnsorted = recordId === UNSORTED_RECORD_ID;
  if (!isUnsorted && !targetRecord) {
    throw new Error('Capture target record is required for a book capture.');
  }

  const highlightId = captureHighlightId(captureId);
  const dedupeKey = captureDedupeKey(captureId);
  for (const existing of options.existingHighlights ?? []) {
    const sameIdentity = existing.id === highlightId || existing.dedupe_key === dedupeKey;
    if (sameIdentity && existing.record_id !== recordId) {
      throw new Error('This capture was already saved to a different book.');
    }
  }

  const sourceId = captureSourceId(capture.mode);
  const sourceUrl = sanitizedSourceUrl(capture.sourceUrl);
  const sourceTitle = sanitizedSourceTitle(capture.sourceTitle);
  const linkedDocHash = !isUnsorted ? (targetRecord?.linked_doc_hash ?? null) : null;
  const canonicalDoc = options.canonicalDoc ?? null;
  const canAlign = Boolean(linkedDocHash && canonicalDoc && canonicalDoc.cts_hash === linkedDocHash && quote);

  let alignment: ImportedHighlightAlignment;
  if (!quote) {
    alignment = quoteOnlyAlignment('empty_quote');
  } else if (isUnsorted) {
    alignment = quoteOnlyAlignment('unsorted');
  } else if (!linkedDocHash) {
    alignment = quoteOnlyAlignment('no_linked_document');
  } else if (!canonicalDoc || canonicalDoc.cts_hash !== linkedDocHash) {
    alignment = quoteOnlyAlignment('document_unavailable');
  } else {
    alignment = toStoredAlignment(alignQuoteToDocument(quote, canonicalDoc));
  }

  const annotationProjections: SaveAnnotationInput[] = [];
  const materializedIds: string[] = [];
  if (canAlign && alignment.status === 'placed' && canonicalDoc && linkedDocHash) {
    if (!authorId?.trim()) {
      throw new Error('Capture save requires an author id for placed highlights.');
    }
    alignment.segments.forEach((segment, segmentIndex) => {
      const anchor = extractCtsAnchor(canonicalDoc, segment.block_index, segment.start_offset, segment.end_offset);
      if (!anchor) return;
      const annotationId = captureProjectionId(captureId, segmentIndex);
      annotationProjections.push({
        id: annotationId,
        doc_hash: linkedDocHash,
        group_id: PERSONAL_GROUP_ID,
        author_id: authorId,
        type: 'highlight',
        highlight_color: capture.color ?? 'amber',
        anchor,
        // The reader's note rides on the first segment only.
        body_text: segmentIndex === 0 && note ? note : undefined,
        created_at: now,
        updated_at: now,
        hlc: tickHlc(now),
        sync_status: 'local',
        local_doc_hash: linkedDocHash,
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

  const readingRecords: ReadingRecordInput[] = [];
  if (isUnsorted) {
    readingRecords.push({
      id: UNSORTED_RECORD_ID,
      title: UNSORTED_RECORD_TITLE,
      author: null,
      linked_doc_hash: null,
      cover_style: coverStyleForRecordId(UNSORTED_RECORD_ID),
      status: 'unknown',
      source_progress: null,
      import_source_id: sourceId,
      created_at:
        targetRecord && targetRecord.id === UNSORTED_RECORD_ID ? targetRecord.created_at : now,
      updated_at: now,
    });
  } else if (targetRecord && options.createTargetRecord) {
    readingRecords.push({
      id: targetRecord.id,
      title: targetRecord.title,
      author: targetRecord.author,
      identifiers: targetRecord.identifiers,
      linked_doc_hash: targetRecord.linked_doc_hash,
      cover_asset_id: targetRecord.cover_asset_id,
      cover_style: targetRecord.cover_style ?? coverStyleForRecordId(targetRecord.id),
      status: targetRecord.status ?? 'reading',
      source_progress: null,
      import_source_id: sourceId,
      created_at: targetRecord.created_at,
      updated_at: now,
    });
  } else if (targetRecord) {
    // Patch-only upsert: never rewrite the book's title, link, or progress.
    readingRecords.push({ id: targetRecord.id, updated_at: now });
  }

  const provenance: Record<string, unknown> = {
    sourceKind: captureSourceKind(capture.mode),
    mode: capture.mode,
    captureId,
    batchId,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(sourceTitle ? { sourceTitle } : {}),
    ...(capture.provider?.trim() ? { provider: capture.provider.trim() } : {}),
  };

  const highlight: ImportedHighlightInput = {
    id: highlightId,
    record_id: recordId,
    import_source_id: sourceId,
    batch_id: batchId,
    external_key: captureId,
    dedupe_key: dedupeKey,
    kind: quote ? 'highlight' : 'note',
    quote: quote || null,
    note: note || null,
    color: capture.color ?? 'amber',
    source_created_at: new Date(now).toISOString(),
    source_updated_at: new Date(now).toISOString(),
    provenance,
    alignment,
    materialized_annotation_ids: materializedIds,
    pinned_placement: false,
    user_edited_fields: [],
    source_removed: false,
    created_at: now,
    updated_at: now,
  };

  const input: CommitReadingImportInput = {
    batch_id: batchId,
    source: {
      id: sourceId,
      kind: captureSourceKind(capture.mode),
      label: captureSourceLabel(capture.mode),
      metadata: {
        mode: capture.mode,
        ...(sourceUrl ? { sourceUrl } : {}),
        ...(sourceTitle ? { sourceTitle } : {}),
      },
      created_at: now,
      updated_at: now,
    },
    summary: {
      capture: true,
      mode: capture.mode,
      capture_id: captureId,
      highlights_placed: alignment.status === 'placed' ? 1 : 0,
      highlights_needs_review: alignment.status === 'needs_review' ? 1 : 0,
      highlights_quote_only: alignment.status === 'quote_only' ? 1 : 0,
    },
    reading_records: readingRecords,
    imported_highlights: [highlight],
    annotation_projections: annotationProjections,
    now,
  };

  return {
    input,
    recordId,
    highlightId,
    dedupeKey,
    alignmentStatus: alignment.status,
    materializedAnnotationIds: materializedIds,
    quote,
    note,
  };
}

// ---------------------------------------------------------------------------
// Matching across the library
// ---------------------------------------------------------------------------

export interface CaptureCandidate {
  recordId: string;
  recordTitle: string;
  linkedDocHash: string | null;
  status: 'placed' | 'needs_review' | 'quote_only';
  method: 'exact' | 'fuzzy' | 'none';
  confidence: number;
  /** Short human evidence label, e.g. "Found in this book". */
  label: string;
  alignment: QuoteAlignment;
}

export function captureCandidateLabel(status: CaptureCandidate['status']): string {
  switch (status) {
    case 'placed':
      return 'Found in this book';
    case 'needs_review':
      return 'Needs review';
    default:
      return 'Not found in this book';
  }
}

function candidateForRecord(
  record: StoredReadingRecord,
  quote: string,
  canonicalDoc: CanonicalDocument
): CaptureCandidate {
  const alignment = alignQuoteToDocument(quote, canonicalDoc);
  return {
    recordId: record.id,
    recordTitle: record.title,
    linkedDocHash: record.linked_doc_hash,
    status: alignment.status,
    method: alignment.method,
    confidence: alignment.confidence,
    label: captureCandidateLabel(alignment.status),
    alignment,
  };
}

function coveredDocHashes(records: readonly StoredReadingRecord[]): Set<string> {
  const covered = new Set<string>();
  for (const record of records) {
    if (record.linked_doc_hash) covered.add(record.linked_doc_hash);
  }
  return covered;
}

function matchingRecords(
  records: readonly StoredReadingRecord[],
  documents?: readonly StoredDocumentWithProgress[] | null
): StoredReadingRecord[] {
  const docHashes = documents ? new Set(documents.map((d) => d.cts_hash)) : null;
  return records.filter((record) => {
    if (isUnsortedRecord(record)) return false;
    if (!record.linked_doc_hash) return false;
    if (record.linked_document_available === false && docHashes?.has(record.linked_doc_hash) !== true) return false;
    if (docHashes && !docHashes.has(record.linked_doc_hash)) return false;
    return true;
  });
}

/**
 * Align a quote against already-loaded canonical documents, best-effort:
 * records without a loaded document are skipped, never guessed at.
 * Results are sorted by confidence (placed evidence first).
 */
export function alignCaptureCandidates(args: {
  quote: string;
  records: readonly StoredReadingRecord[];
  canonicalDocsByHash: ReadonlyMap<string, CanonicalDocument>;
  documents?: readonly StoredDocumentWithProgress[] | null;
}): CaptureCandidate[] {
  const quote = repairCapturedText(args.quote ?? '');
  if (!quote) return [];
  const candidates: CaptureCandidate[] = [];
  for (const record of matchingRecords(args.records, args.documents)) {
    const docHash = record.linked_doc_hash!;
    const doc = args.canonicalDocsByHash.get(docHash);
    if (!doc || doc.cts_hash !== docHash) continue;
    try {
      candidates.push(candidateForRecord(record, quote, doc));
    } catch {
      // Best-effort: one unreadable book never blocks the others.
    }
  }
  // Plain shelf documents with no reading record yet are searched too;
  // their candidate id is the record a save would create for them.
  const covered = coveredDocHashes(args.records);
  const docMetas = new Map((args.documents ?? []).map((d) => [d.cts_hash, d]));
  const extraHashes = args.documents
    ? args.documents.map((d) => d.cts_hash)
    : [...args.canonicalDocsByHash.keys()];
  for (const docHash of extraHashes) {
    if (covered.has(docHash)) continue;
    const doc = args.canonicalDocsByHash.get(docHash);
    if (!doc || doc.cts_hash !== docHash) continue;
    const meta = docMetas.get(docHash);
    const record = meta
      ? syntheticRecordForDocument(meta)
      : syntheticRecordForDocument({
          cts_hash: docHash,
          title: doc.title,
          author: doc.author ?? null,
          opfs_cts_path: '',
          total_blocks: doc.total_blocks,
          shingle_signature: [],
          created_at: 0,
          high_water_block: 0,
          high_water_offset: 0,
          progress_updated_at: 0,
          language: doc.language ?? null,
          cover_asset_id: doc.cover_asset_id ?? null,
          progress_pct: null,
          finished_at: null,
          last_opened_at: null,
        });
    try {
      candidates.push(candidateForRecord(record, quote, doc));
    } catch {
      // Best-effort, as above.
    }
  }
  return candidates.sort((a, b) => b.confidence - a.confidence || a.recordTitle.localeCompare(b.recordTitle));
}

export type LoadCanonicalDoc = (
  doc: StoredDocumentWithProgress
) => Promise<CanonicalDocument | null | undefined>;

/**
 * Find candidate books for a quote by loading each linked document
 * best-effort (failures are skipped). The result includes every book
 * that was actually searched, with its placed / needs_review /
 * quote_only verdict and confidence; callers must not auto-pick when
 * more than one book has placed evidence.
 */
export async function findCaptureCandidates(args: {
  quote: string;
  records: readonly StoredReadingRecord[];
  documents: readonly StoredDocumentWithProgress[];
  loadCanonicalDoc: LoadCanonicalDoc;
}): Promise<CaptureCandidate[]> {
  const quote = repairCapturedText(args.quote ?? '');
  if (!quote) return [];
  const byHash = new Map<string, StoredDocumentWithProgress>();
  for (const doc of args.documents) byHash.set(doc.cts_hash, doc);
  const candidates: CaptureCandidate[] = [];
  for (const record of matchingRecords(args.records, args.documents)) {
    const docHash = record.linked_doc_hash!;
    const docMeta = byHash.get(docHash);
    if (!docMeta) continue;
    let canonical: CanonicalDocument | null | undefined;
    try {
      canonical = await args.loadCanonicalDoc(docMeta);
    } catch {
      continue;
    }
    if (!canonical || canonical.cts_hash !== docHash) continue;
    try {
      candidates.push(candidateForRecord(record, quote, canonical));
    } catch {
      // Skip this book; the rest of the search still counts.
    }
  }
  // Plain shelf documents with no reading record yet join the search;
  // saving to one creates its record in the same batch.
  const covered = coveredDocHashes(args.records);
  for (const docMeta of args.documents) {
    if (covered.has(docMeta.cts_hash)) continue;
    let canonical: CanonicalDocument | null | undefined;
    try {
      canonical = await args.loadCanonicalDoc(docMeta);
    } catch {
      continue;
    }
    if (!canonical || canonical.cts_hash !== docMeta.cts_hash) continue;
    try {
      candidates.push(candidateForRecord(syntheticRecordForDocument(docMeta), quote, canonical));
    } catch {
      // Skip this book; the rest of the search still counts.
    }
  }
  return candidates.sort((a, b) => b.confidence - a.confidence || a.recordTitle.localeCompare(b.recordTitle));
}

/**
 * Reduce rich candidates to the core capture reducer's match verdict.
 * Placed only for a single placed book with no rival placed evidence;
 * several placed/needs-review books are ambiguous (the reader must
 * choose); anything else is no match. Needs-review evidence alone
 * never auto-selects a book.
 */
export function captureMatchFromCandidates(
  candidates: readonly CaptureCandidate[]
): CaptureMatch {
  const placed = candidates.filter((c) => c.status === 'placed');
  if (placed.length === 1) {
    return {
      kind: 'placed',
      candidate: { bookId: placed[0].recordId, label: placed[0].recordTitle, score: placed[0].confidence },
    };
  }
  if (placed.length > 1) {
    return {
      kind: 'ambiguous',
      candidates: placed.map((c) => ({ bookId: c.recordId, label: c.recordTitle, score: c.confidence })),
    };
  }
  return { kind: 'no_match' };
}
