/**
 * Transactional engine for companion reading imports (schema v8).
 *
 * This module is the only writer of reading_records / import_sources /
 * import_batches / imported_highlights, plus the materialized personal
 * annotations a batch creates. It is deliberately DB-host-agnostic: the
 * storage worker adapts its sqlite-wasm Database, and tests adapt
 * node:sqlite, both to {@link ReadingImportDb}. All multi-statement
 * operations run inside one transaction; any validation or constraint
 * failure rolls the whole operation back.
 *
 * The engine parses nothing and aligns nothing. Callers (the UI/import
 * service, using src/core/readingImport) prepare records, highlights,
 * alignments, and personal annotation projections; this module validates
 * link/dedupe/projection integrity, records full before-images for undo,
 * and writes. Import-mode protection for reader-owned state: existing
 * annotation rows and pinned placements are never overwritten by a batch,
 * user_edited_fields are never dropped, and existing reading-record
 * reader fields (title/author/cover/status/identifiers/link) follow the
 * merge rules in mergeReadingRecord. Direct upserts remain authoritative.
 *
 * Undo semantics (one-shot, conflict-reporting):
 * - Commit captures, per touched row, the full before-image (null when the
 *   batch created the row) and a version stamp of the row as the batch left
 *   it (updated_at|hlc for our tables; hlc|updated_at|created_at for
 *   annotations). Commits/imports ignore caller stamps on existing
 *   record/highlight/source rows and always mint a fresh one, so any later
 *   write — even an identical re-touch under a reused caller stamp — is
 *   visible to undo. Annotation rows are only ever inserted by imports
 *   (existing rows are referenced untouched), so their stamps come from
 *   the inserting caller, who ticks HLC/updated_at per the app convention.
 * - Undo restores a row only when its current stamp still equals the
 *   after-stamp. A row edited, re-imported, or deleted after the batch is
 *   reported in `conflicts` and left untouched — later edits are never
 *   clobbered. Rows the batch created are deleted under the same guard,
 *   unless a surviving highlight (conflict-skipped or from a later batch)
 *   still references a materialized annotation, or later highlights still
 *   belong to a record the batch created; those are conflicts too. A
 *   highlight is likewise never restored to a before-image whose
 *   materialized annotations will not exist after the undo
 *   (`materialized_annotation_missing`): it keeps its current state so it
 *   never dangles. Annotation and highlight decisions are computed before
 *   either is applied, in dependency order.
 * - The batch is marked undone in the same transaction even when conflicts
 *   were reported; a second undo is an idempotent no-op
 *   (`already_undone: true`). Re-committing an undone batch id is rejected:
 *   use a fresh batch id for a re-import.
 * - Duplicate commit (same batch id, not undone) is an idempotent no-op
 *   returning the original counts.
 */
import {
  PERSONAL_GROUP_ID,
  type CommitReadingImportInput,
  type GetReadingRecordInput,
  type ImportSourceInput,
  type ImportedHighlightAlignment,
  type ImportedHighlightInput,
  type ListReadingRecordsInput,
  type ReadingImportCommitResult,
  type ReadingImportUndoConflict,
  type ReadingImportUndoResult,
  type ReadingImportUndoSnapshot,
  type ReadingRecordFields,
  type ReadingRecordInput,
  type SaveAnnotationInput,
  type StoredImportBatch,
  type StoredImportSource,
  type StoredImportedHighlight,
  type StoredReadingRecord,
} from './rpcTypes';
import {
  buildDeleteImportSourceRowSql,
  buildDeleteImportedHighlightRowSql,
  buildDeleteNoteFtsSql,
  buildDeleteReadingRecordRowSql,
  buildFindImportedHighlightByDedupeSql,
  buildGetImportBatchSql,
  buildGetImportedHighlightSql,
  buildGetImportSourceSql,
  buildGetReadingRecordByDocumentHashSql,
  buildGetReadingRecordRowSql,
  buildGetReadingRecordSql,
  buildInsertImportBatchSql,
  buildInsertNoteFtsSql,
  buildListImportBatchesSql,
  buildListImportedHighlightsSql,
  buildListReadingRecordsSql,
  buildMarkImportBatchUndoneSql,
  buildRestoreReadingRecordSql,
  buildSaveAnnotationSql,
  buildSoftDeleteReadingRecordSql,
  buildUpsertImportSourceRowSql,
  buildUpsertImportedHighlightRowSql,
  buildUpsertReadingRecordRowSql,
  buildUpsertResolvedAnchorSql,
  SQL_LIST_IMPORT_SOURCES,
  mapRowToImportBatch,
  mapRowToImportSource,
  mapRowToImportedHighlight,
  mapRowToReadingRecordFields,
  mapRowToStoredReadingRecord,
  type SqlBindValue,
} from './storageSchema';

export interface ReadingImportDb {
  query(sql: string, params?: SqlBindValue[]): Record<string, unknown>[];
  run(sql: string, params?: SqlBindValue[]): void;
  transaction<T>(fn: () => T): T;
}

let hlcCounter = 0;

/** A fresh, unique version stamp in HLC shape; uniqueness is what undo relies on. */
export function newHlc(now: number): string {
  const wall = String(Math.max(0, Math.floor(now))).padStart(15, '0');
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  const uniq =
    typeof cryptoObj?.randomUUID === 'function'
      ? cryptoObj.randomUUID()
      : `${(++hlcCounter).toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${wall}-0000-${uniq}`;
}

function stampOf(row: { updated_at: number; hlc: string | null }): string {
  return `${row.updated_at}|${row.hlc ?? ''}`;
}

function stampOfAnnotationRow(row: Record<string, unknown>): string {
  return `${String(row.hlc ?? '')}|${String(row.updated_at ?? '')}|${String(row.created_at ?? '')}`;
}

function requireId(value: unknown, label: string): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw new Error(`${label} requires a non-empty id.`);
  return id;
}

function finiteOrNow(value: number | undefined, now: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : now;
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => String(v)).filter(Boolean))];
}

function runQ(db: ReadingImportDb, sql: string, params: SqlBindValue[] = []): void {
  db.run(sql, params);
}

function queryOne(db: ReadingImportDb, sql: string, params: SqlBindValue[] = []): Record<string, unknown> | null {
  return db.query(sql, params)[0] ?? null;
}

// --- Row reads ---

function getRecordRow(db: ReadingImportDb, id: string): ReadingRecordFields | null {
  const q = buildGetReadingRecordRowSql(id);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToReadingRecordFields(row) : null;
}

function getSourceRow(db: ReadingImportDb, id: string): StoredImportSource | null {
  const q = buildGetImportSourceSql(id);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToImportSource(row) : null;
}

function getHighlightRow(db: ReadingImportDb, id: string): StoredImportedHighlight | null {
  const q = buildGetImportedHighlightSql(id);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToImportedHighlight(row) : null;
}

function findHighlightByDedupe(
  db: ReadingImportDb,
  recordId: string,
  dedupeKey: string
): StoredImportedHighlight | null {
  const q = buildFindImportedHighlightByDedupeSql(recordId, dedupeKey);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToImportedHighlight(row) : null;
}

function getAnnotationRaw(db: ReadingImportDb, id: string): Record<string, unknown> | null {
  return queryOne(db, 'SELECT * FROM annotations WHERE id = ?', [id]);
}

/** True when the reader deleted this annotation (tombstone survives purge). */
function isAnnotationTombstoned(db: ReadingImportDb, annotationId: string): boolean {
  return (
    queryOne(db, 'SELECT 1 AS present FROM deleted_annotations WHERE annotation_id = ?', [
      annotationId,
    ]) != null
  );
}

function getAnchorRaw(db: ReadingImportDb, id: string): Record<string, unknown> | null {
  return queryOne(db, 'SELECT * FROM local_resolved_anchors WHERE annotation_id = ?', [id]);
}

/** Snapshot-safe copy of a raw row: BLOBs become number arrays (restored as bytes). */
function serializeRawRow(row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) out[key] = [...value];
    else if (value instanceof ArrayBuffer) out[key] = [...new Uint8Array(value)];
    else out[key] = value ?? null;
  }
  return out;
}

function deserializeRawRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  if (Array.isArray(out.waveform_peaks)) {
    out.waveform_peaks = Uint8Array.from(out.waveform_peaks as number[]);
  }
  return out;
}

// --- Merge (patch) helpers ---

function checkLinkedDocFree(
  db: ReadingImportDb,
  linkedDocHash: string | null,
  selfId: string
): void {
  if (!linkedDocHash) return;
  const q = buildGetReadingRecordByDocumentHashSql(linkedDocHash);
  const row = queryOne(db, q.sql, q.params);
  if (row && String(row.id) !== selfId) {
    throw new Error(
      `Document ${linkedDocHash} is already linked to reading record ${String(row.id)}.`
    );
  }
}

function mergeReadingRecord(
  existing: ReadingRecordFields | null,
  input: ReadingRecordInput,
  now: number,
  fallbackSourceId: string | null,
  mode: 'import' | 'direct' = 'direct'
): ReadingRecordFields {
  const updatedAt = finiteOrNow(input.updated_at, now);
  // Existing rows always get a fresh worker stamp: a caller re-touching a row
  // with an identical (hlc, updated_at) pair must still be visible to undo's
  // stamp comparison, even when the content happens to be unchanged.
  const hlc = existing ? newHlc(updatedAt) : (input.hlc ?? newHlc(updatedAt));
  if (!existing) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) throw new Error(`Reading record ${input.id} requires a title.`);
    return {
      id: input.id,
      title,
      author: input.author ?? null,
      identifiers: input.identifiers ?? null,
      linked_doc_hash: input.linked_doc_hash ? String(input.linked_doc_hash) : null,
      cover_asset_id: input.cover_asset_id ?? null,
      cover_style: input.cover_style ?? null,
      status: typeof input.status === 'string' && input.status ? input.status : 'reading',
      source_progress: input.source_progress ?? null,
      import_source_id: input.import_source_id ?? fallbackSourceId,
      created_at: finiteOrNow(input.created_at, now),
      updated_at: updatedAt,
      hlc,
      deleted_at: null,
    };
  }
  if (mode === 'import') {
    // Import mode (batch commit) never overwrites the reader's own record
    // fields. Exact rule for an existing record:
    // - title, status: always preserved.
    // - author, cover_asset_id, cover_style: preserved when already set;
    //   filled from the import only while currently null.
    // - identifiers: merged key-by-key, existing keys win, missing keys added.
    // - linked_doc_hash: fills a null link; the same link is fine; changing a
    //   non-null link to a different document is rejected (relinking is the
    //   explicit link/unlink RPC's job), and imports never unlink.
    // - source_progress and import_source_id: imports may update these.
    const incomingLink =
      input.linked_doc_hash === undefined
        ? undefined
        : input.linked_doc_hash
          ? String(input.linked_doc_hash)
          : null;
    if (existing.linked_doc_hash && incomingLink && incomingLink !== existing.linked_doc_hash) {
      throw new Error(
        `Reading record ${existing.id} is already linked to document ${existing.linked_doc_hash}; refusing to relink to ${incomingLink} during import (use linkReadingRecordToDocument).`
      );
    }
    return {
      ...existing,
      author: existing.author ?? input.author ?? null,
      identifiers:
        input.identifiers == null
          ? existing.identifiers
          : { ...input.identifiers, ...(existing.identifiers ?? {}) },
      linked_doc_hash: existing.linked_doc_hash ?? incomingLink ?? null,
      cover_asset_id: existing.cover_asset_id ?? input.cover_asset_id ?? null,
      cover_style: existing.cover_style ?? input.cover_style ?? null,
      source_progress:
        input.source_progress !== undefined ? input.source_progress : existing.source_progress,
      import_source_id:
        input.import_source_id !== undefined
          ? input.import_source_id
          : (fallbackSourceId ?? existing.import_source_id),
      updated_at: updatedAt,
      hlc,
      deleted_at: null,
    };
  }
  return {
    ...existing,
    title:
      typeof input.title === 'string' && input.title.trim() ? input.title : existing.title,
    author: input.author !== undefined ? input.author : existing.author,
    identifiers: input.identifiers !== undefined ? input.identifiers : existing.identifiers,
    linked_doc_hash:
      input.linked_doc_hash !== undefined
        ? input.linked_doc_hash
          ? String(input.linked_doc_hash)
          : null
        : existing.linked_doc_hash,
    cover_asset_id:
      input.cover_asset_id !== undefined ? input.cover_asset_id : existing.cover_asset_id,
    cover_style: input.cover_style !== undefined ? input.cover_style : existing.cover_style,
    status:
      typeof input.status === 'string' && input.status ? input.status : existing.status,
    source_progress:
      input.source_progress !== undefined ? input.source_progress : existing.source_progress,
    import_source_id:
      input.import_source_id !== undefined
        ? input.import_source_id
        : (fallbackSourceId ?? existing.import_source_id),
    updated_at: updatedAt,
    hlc,
    // An explicit upsert is an intentional write: it resurrects a soft-deleted record.
    deleted_at: null,
  };
}
function mergeImportSource(
  existing: StoredImportSource | null,
  input: ImportSourceInput,
  now: number
): StoredImportSource {
  const updatedAt = finiteOrNow(input.updated_at, now);
  const hlc = existing ? newHlc(updatedAt) : (input.hlc ?? newHlc(updatedAt));
  if (!existing) {
    const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
    if (!kind) throw new Error(`Import source ${input.id} requires a kind.`);
    return {
      id: input.id,
      kind,
      label: input.label ?? null,
      metadata: input.metadata ?? null,
      cursor: input.cursor ?? null,
      created_at: finiteOrNow(input.created_at, now),
      updated_at: updatedAt,
      hlc,
    };
  }
  return {
    ...existing,
    kind: typeof input.kind === 'string' && input.kind.trim() ? input.kind : existing.kind,
    label: input.label !== undefined ? input.label : existing.label,
    metadata: input.metadata !== undefined ? input.metadata : existing.metadata,
    cursor: input.cursor !== undefined ? input.cursor : existing.cursor,
    updated_at: updatedAt,
    hlc,
  };
}

const HIGHLIGHT_TEXT_FIELDS = [
  'kind',
  'quote',
  'note',
  'location',
  'location_start',
  'location_end',
  'page',
  'chapter',
  'color',
  'source_created_at',
  'source_updated_at',
  'external_key',
  'provenance',
] as const;

/** Downgrade a placement whose materialized annotation was deleted by the reader. */
function deletedAnnotationQuoteOnlyAlignment(): ImportedHighlightAlignment {
  return {
    status: 'quote_only',
    method: 'none',
    confidence: 0,
    segments: [],
    reasons: ['materialized_annotation_deleted'],
    occurrenceCount: 0,
  };
}

function validateAlignment(input: ImportedHighlightInput): void {
  const alignment = input.alignment;
  if (alignment == null) return;
  const ok =
    typeof alignment === 'object' &&
    !Array.isArray(alignment) &&
    typeof alignment.status === 'string' &&
    Array.isArray(alignment.segments);
  if (!ok) {
    throw new Error(`Imported highlight ${input.id} has a malformed alignment.`);
  }
}

function mergeImportedHighlight(
  existing: StoredImportedHighlight | null,
  input: ImportedHighlightInput,
  now: number,
  opts: { mode: 'import' | 'direct'; batchId: string | null; fallbackSourceId: string | null }
): StoredImportedHighlight {
  validateAlignment(input);
  const updatedAt = finiteOrNow(input.updated_at, now);
  const hlc = existing ? newHlc(updatedAt) : (input.hlc ?? newHlc(updatedAt));
  if (!existing) {
    const dedupeKey = typeof input.dedupe_key === 'string' ? input.dedupe_key.trim() : '';
    if (!dedupeKey) {
      throw new Error(`Imported highlight ${input.id} requires a dedupe_key.`);
    }
    return {
      id: input.id,
      record_id: input.record_id,
      import_source_id: input.import_source_id ?? opts.fallbackSourceId,
      batch_id: opts.batchId ?? input.batch_id ?? null,
      external_key: input.external_key ?? null,
      dedupe_key: dedupeKey,
      kind: typeof input.kind === 'string' && input.kind ? input.kind : 'highlight',
      quote: input.quote ?? null,
      note: input.note ?? null,
      location: input.location ?? null,
      location_start: input.location_start ?? null,
      location_end: input.location_end ?? null,
      page: input.page ?? null,
      chapter: input.chapter ?? null,
      color: input.color ?? null,
      source_created_at: input.source_created_at ?? null,
      source_updated_at: input.source_updated_at ?? null,
      provenance: input.provenance ?? null,
      alignment: input.alignment ?? null,
      materialized_annotation_ids: dedupeStrings(input.materialized_annotation_ids ?? []),
      pinned_placement: Boolean(input.pinned_placement),
      user_edited_fields: dedupeStrings(input.user_edited_fields ?? []),
      source_removed_at: input.source_removed ? now : null,
      created_at: finiteOrNow(input.created_at, now),
      updated_at: updatedAt,
      hlc,
    };
  }

  const edited = new Set(existing.user_edited_fields);
  const out: StoredImportedHighlight = { ...existing };
  for (const field of HIGHLIGHT_TEXT_FIELDS) {
    // Import-mode merges never overwrite fields the reader edited locally.
    if (opts.mode === 'import' && edited.has(field)) continue;
    const value = input[field];
    if (value === undefined) continue;
    if (field === 'kind') {
      if (typeof value === 'string' && value) out.kind = value;
    } else {
      (out as unknown as Record<string, unknown>)[field] = value;
    }
  }
  if (input.dedupe_key !== undefined) {
    const dedupeKey = typeof input.dedupe_key === 'string' ? input.dedupe_key.trim() : '';
    if (!dedupeKey) throw new Error(`Imported highlight ${input.id} has an empty dedupe_key.`);
    if (!(opts.mode === 'import' && edited.has('dedupe_key'))) out.dedupe_key = dedupeKey;
  }
  // A pinned placement is the reader's: imports do not move it or its alignment.
  const pinnedKeepsPlacement = opts.mode === 'import' && existing.pinned_placement;
  if (!pinnedKeepsPlacement) {
    if (input.alignment !== undefined) out.alignment = input.alignment;
    if (input.materialized_annotation_ids !== undefined) {
      out.materialized_annotation_ids = dedupeStrings(input.materialized_annotation_ids);
    }
  }
  // Imports never pin or unpin an existing highlight; only the direct
  // (reader-authored) path may change pinned_placement. user_edited_fields
  // are unioned below in both modes, so imports can never drop them either.
  if (opts.mode === 'direct' && typeof input.pinned_placement === 'boolean') {
    out.pinned_placement = input.pinned_placement;
  }
  out.user_edited_fields = dedupeStrings([
    ...existing.user_edited_fields,
    ...(input.user_edited_fields ?? []),
  ]);
  if (input.source_removed === true) {
    out.source_removed_at = existing.source_removed_at ?? now;
  } else if (input.source_removed === false) {
    out.source_removed_at = null;
  }
  if (input.import_source_id !== undefined) out.import_source_id = input.import_source_id;
  else if (out.import_source_id == null && opts.fallbackSourceId) {
    out.import_source_id = opts.fallbackSourceId;
  }
  out.batch_id = opts.batchId ?? (input.batch_id !== undefined ? input.batch_id : existing.batch_id);
  out.updated_at = updatedAt;
  out.hlc = hlc;
  return out;
}

function checkMaterializedLinks(
  db: ReadingImportDb,
  highlight: StoredImportedHighlight,
  record: ReadingRecordFields,
  projectionDocHashById: ReadonlyMap<string, string>
): void {
  if (highlight.materialized_annotation_ids.length === 0) return;
  if (!record.linked_doc_hash) {
    throw new Error(
      `Imported highlight ${highlight.id} materializes annotations but its record ${record.id} has no linked document.`
    );
  }
  for (const annotationId of highlight.materialized_annotation_ids) {
    const projectionDoc = projectionDocHashById.get(annotationId);
    if (projectionDoc !== undefined && projectionDoc !== record.linked_doc_hash) {
      throw new Error(
        `Annotation projection ${annotationId} is for document ${projectionDoc}, not the linked document ${record.linked_doc_hash} of record ${record.id}.`
      );
    }
    if (isAnnotationTombstoned(db, annotationId)) {
      throw new Error(
        `Materialized annotation ${annotationId} for imported highlight ${highlight.id} was deleted by the reader and cannot be re-linked.`
      );
    }
    const raw = getAnnotationRaw(db, annotationId);
    if (!raw) {
      if (projectionDoc === undefined) {
        throw new Error(
          `Materialized annotation ${annotationId} for highlight ${highlight.id} was not provided in this batch and is not stored.`
        );
      }
      continue;
    }
    if (String(raw.doc_hash) !== record.linked_doc_hash) {
      throw new Error(
        `Materialized annotation ${annotationId} belongs to document ${String(raw.doc_hash)}, not the linked document ${record.linked_doc_hash} of record ${record.id}.`
      );
    }
  }
}
// --- Annotation materialization (mirrors the saveAnnotation handler, minus nothing) ---

function syncNoteFts(db: ReadingImportDb, annotation: SaveAnnotationInput): void {
  const delQ = buildDeleteNoteFtsSql(annotation.id);
  runQ(db, delQ.sql, delQ.params);
  const combined = [annotation.body_text, annotation.transcript_text]
    .filter((s) => typeof s === 'string' && s.trim())
    .join('\n');
  if (combined) {
    const localHash = annotation.local_doc_hash ?? annotation.doc_hash;
    const insQ = buildInsertNoteFtsSql(annotation.id, localHash, combined);
    runQ(db, insQ.sql, insQ.params);
  }
}

function applyAnnotationProjection(db: ReadingImportDb, input: SaveAnnotationInput): void {
  // Personal margin only: these rows never enter group sync.
  const forced: SaveAnnotationInput = { ...input, sync_status: 'local' };
  const saveQ = buildSaveAnnotationSql(forced);
  runQ(db, saveQ.sql, saveQ.params);
  const anchorQ = buildUpsertResolvedAnchorSql(forced);
  runQ(db, anchorQ.sql, anchorQ.params);
  syncNoteFts(db, forced);
}

/** Rebuild notes_fts for an existing annotation row after its body changes. */
function resyncNoteFtsForExistingRow(
  db: ReadingImportDb,
  annotationId: string,
  bodyText: string | null,
  transcriptText: string | null,
  fallbackDocHash: string
): void {
  const delQ = buildDeleteNoteFtsSql(annotationId);
  runQ(db, delQ.sql, delQ.params);
  const combined = [bodyText, transcriptText]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  if (!combined) return;
  const anchor = getAnchorRaw(db, annotationId);
  const localHash =
    anchor && anchor.local_doc_hash != null ? String(anchor.local_doc_hash) : fallbackDocHash;
  const insQ = buildInsertNoteFtsSql(annotationId, localHash, combined);
  runQ(db, insQ.sql, insQ.params);
}

/**
 * Propagate a source-updated note onto an untouched auto-generated
 * annotation. Only body_text/updated_at/hlc change (reactions, audio,
 * transcript etc. stay), and notes_fts is rebuilt.
 */
function updateAnnotationBodyFromSource(
  db: ReadingImportDb,
  annotationId: string,
  rawRow: Record<string, unknown>,
  nextBody: string | null,
  now: number
): void {
  const hlc = newHlc(now);
  runQ(db, 'UPDATE annotations SET body_text = ?, updated_at = ?, hlc = ? WHERE id = ?', [
    nextBody,
    now,
    hlc,
    annotationId,
  ]);
  const transcript =
    rawRow.transcript_text == null ? null : String(rawRow.transcript_text);
  resyncNoteFtsForExistingRow(
    db,
    annotationId,
    nextBody,
    transcript,
    String(rawRow.doc_hash ?? '')
  );
}

const ANNOTATION_COLUMNS = [
  'id', 'doc_hash', 'group_id', 'author_id', 'type', 'highlight_color', 'source_cts_hash',
  'block_index', 'start_offset', 'end_offset', 'relative_progress', 'exact', 'prefix', 'suffix',
  'body_text', 'audio_opfs_path', 'audio_remote_url', 'waveform_peaks', 'sync_status',
  'created_at', 'parent_id', 'updated_at', 'hlc', 'reactions_json', 'transcript_text',
  'unlock_at_block', 'unlock_chapter_title', 'signature', 'signer_public_jwk',
  'continuation_json', 'continuation_signature',
] as const;

function restoreAnnotationRaw(
  db: ReadingImportDb,
  before: Record<string, unknown>,
  beforeAnchor: Record<string, unknown> | null
): void {
  const row = deserializeRawRow(before);
  runQ(
    db,
    `INSERT OR REPLACE INTO annotations (${ANNOTATION_COLUMNS.join(', ')})
     VALUES (${ANNOTATION_COLUMNS.map(() => '?').join(', ')})`,
    ANNOTATION_COLUMNS.map((col) => (row[col] ?? null) as SqlBindValue)
  );
  if (beforeAnchor) {
    runQ(
      db,
      `INSERT OR REPLACE INTO local_resolved_anchors
         (annotation_id, local_doc_hash, local_block_index, local_start_offset, local_end_offset, resolution_status,
          local_continuation_json, local_last_block, local_last_offset)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        (beforeAnchor.annotation_id ?? null) as SqlBindValue,
        (beforeAnchor.local_doc_hash ?? null) as SqlBindValue,
        (beforeAnchor.local_block_index ?? null) as SqlBindValue,
        (beforeAnchor.local_start_offset ?? null) as SqlBindValue,
        (beforeAnchor.local_end_offset ?? null) as SqlBindValue,
        (beforeAnchor.resolution_status ?? null) as SqlBindValue,
        (beforeAnchor.local_continuation_json ?? null) as SqlBindValue,
        (beforeAnchor.local_last_block ?? null) as SqlBindValue,
        (beforeAnchor.local_last_offset ?? null) as SqlBindValue,
      ]
    );
  } else {
    runQ(db, 'DELETE FROM local_resolved_anchors WHERE annotation_id = ?', [
      String(row.id),
    ]);
  }
  const delQ = buildDeleteNoteFtsSql(String(row.id));
  runQ(db, delQ.sql, delQ.params);
  const combined = [row.body_text, row.transcript_text]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  if (combined) {
    const localHash = beforeAnchor
      ? String(beforeAnchor.local_doc_hash ?? row.doc_hash ?? '')
      : String(row.doc_hash ?? '');
    const insQ = buildInsertNoteFtsSql(String(row.id), localHash, combined);
    runQ(db, insQ.sql, insQ.params);
  }
}

function deleteAnnotationRows(db: ReadingImportDb, id: string): void {
  runQ(db, 'DELETE FROM local_resolved_anchors WHERE annotation_id = ?', [id]);
  const delQ = buildDeleteNoteFtsSql(id);
  runQ(db, delQ.sql, delQ.params);
  runQ(db, 'DELETE FROM annotations WHERE id = ?', [id]);
}

// --- Snapshot collectors ---

interface AnnotationSnapshotEntry {
  id: string;
  before: Record<string, unknown> | null;
  before_anchor: Record<string, unknown> | null;
  after_stamp: string;
}

class SnapshotCollectors {
  source: { id: string; before: StoredImportSource | null; after_stamp: string } | null = null;
  records = new Map<string, { before: ReadingRecordFields | null; after_stamp: string }>();
  highlights = new Map<string, { before: StoredImportedHighlight | null; after_stamp: string }>();
  annotations = new Map<string, AnnotationSnapshotEntry>();

  touchSource(db: ReadingImportDb, id: string): void {
    if (!this.source) this.source = { id, before: getSourceRow(db, id), after_stamp: '' };
  }

  touchRecord(db: ReadingImportDb, id: string): void {
    if (!this.records.has(id)) this.records.set(id, { before: getRecordRow(db, id), after_stamp: '' });
  }

  touchHighlight(db: ReadingImportDb, id: string): void {
    if (!this.highlights.has(id)) {
      this.highlights.set(id, { before: getHighlightRow(db, id), after_stamp: '' });
    }
  }

  touchAnnotation(db: ReadingImportDb, id: string): void {
    if (!this.annotations.has(id)) {
      this.annotations.set(id, {
        id,
        before: serializeRawRow(getAnnotationRaw(db, id)),
        before_anchor: serializeRawRow(getAnchorRaw(db, id)),
        after_stamp: '',
      });
    }
  }

  toSnapshot(batchId: string): ReadingImportUndoSnapshot {
    return {
      version: 1,
      batch_id: batchId,
      import_source: this.source
        ? { id: this.source.id, before: this.source.before, after_stamp: this.source.after_stamp }
        : null,
      reading_records: [...this.records.entries()].map(([id, e]) => ({
        id,
        before: e.before,
        after_stamp: e.after_stamp,
      })),
      imported_highlights: [...this.highlights.entries()].map(([id, e]) => ({
        id,
        before: e.before,
        after_stamp: e.after_stamp,
      })),
      annotations: [...this.annotations.values()],
    };
  }
}

// --- Commit ---

export function commitReadingImport(
  db: ReadingImportDb,
  input: CommitReadingImportInput,
  nowArg?: number
): ReadingImportCommitResult {
  const batchId = requireId(input?.batch_id, 'commitReadingImport');
  const now = finiteOrNow(nowArg ?? input.now, Date.now());
  const recordsIn = input.reading_records ?? [];
  const highlightsIn = input.imported_highlights ?? [];
  const projectionsIn = input.annotation_projections ?? [];

  return db.transaction(() => {
    const batchQ = buildGetImportBatchSql(batchId, false);
    const existingBatchRow = queryOne(db, batchQ.sql, batchQ.params);
    if (existingBatchRow) {
      const existingBatch = mapRowToImportBatch(existingBatchRow);
      if (existingBatch.undone_at != null) {
        throw new Error(
          `Import batch ${batchId} was already undone; commit a re-import under a new batch id.`
        );
      }
      const s = existingBatch.summary ?? {};
      return {
        batch_id: batchId,
        duplicate: true,
        import_source_id: existingBatch.source_id,
        reading_records_upserted: Number(s.reading_records_upserted ?? 0),
        imported_highlights_upserted: Number(s.imported_highlights_upserted ?? 0),
        annotations_materialized: Number(s.annotations_materialized ?? 0),
        highlights_placed: Number(s.highlights_placed ?? 0),
      } satisfies ReadingImportCommitResult;
    }

    // Shape/uniqueness validation (all failures roll back via the transaction).
    const assertUniqueIds = (ids: string[], label: string): void => {
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) throw new Error(`Duplicate ${label} id ${id} in batch ${batchId}.`);
        seen.add(id);
      }
    };
    assertUniqueIds(recordsIn.map((r) => requireId(r?.id, 'Reading record')), 'reading record');
    assertUniqueIds(
      highlightsIn.map((h) => requireId(h?.id, 'Imported highlight')),
      'imported highlight'
    );
    assertUniqueIds(
      projectionsIn.map((a) => requireId(a?.id, 'Annotation projection')),
      'annotation projection'
    );
    const dedupeSeen = new Set<string>();
    for (const h of highlightsIn) {
      if (typeof h.dedupe_key === 'string' && h.dedupe_key.trim()) {
        const key = `${h.record_id}\u0000${h.dedupe_key.trim()}`;
        if (dedupeSeen.has(key)) {
          throw new Error(
            `Duplicate dedupe_key ${h.dedupe_key} for record ${h.record_id} in batch ${batchId}.`
          );
        }
        dedupeSeen.add(key);
      }
    }
    for (const projection of projectionsIn) {
      if (projection.group_id !== PERSONAL_GROUP_ID) {
        throw new Error(
          `Annotation projection ${projection.id} must use the personal group (${PERSONAL_GROUP_ID}), got ${String(projection.group_id)}.`
        );
      }
      if (!projection.doc_hash || !projection.anchor?.source_cts_hash) {
        throw new Error(`Annotation projection ${projection.id} is missing its document anchor.`);
      }
    }

    const snapshots = new SnapshotCollectors();
    let sourceId: string | null = null;

    if (input.source) {
      const sourceIn: ImportSourceInput = { ...input.source, id: requireId(input.source.id, 'Import source') };
      sourceId = sourceIn.id;
      snapshots.touchSource(db, sourceId);
      const merged = mergeImportSource(getSourceRow(db, sourceId), sourceIn, now);
      const q = buildUpsertImportSourceRowSql(merged);
      runQ(db, q.sql, q.params);
      if (snapshots.source) snapshots.source.after_stamp = stampOf(merged);
    }

    for (const recordIn of recordsIn) {
      const recordId = requireId(recordIn.id, 'Reading record');
      snapshots.touchRecord(db, recordId);
      const merged = mergeReadingRecord(getRecordRow(db, recordId), recordIn, now, sourceId, 'import');
      checkLinkedDocFree(db, merged.linked_doc_hash, merged.id);
      const q = buildUpsertReadingRecordRowSql(merged);
      runQ(db, q.sql, q.params);
      const entry = snapshots.records.get(recordId);
      if (entry) entry.after_stamp = stampOf(merged);
    }

    // Resolve every highlight against stored state BEFORE touching any
    // annotation projection: pinned/user-edited protection in the merge
    // decides which annotations this batch may reference at all, and an
    // existing annotation row is never overwritten by an import.
    const plans: Array<{
      input: ImportedHighlightInput;
      existing: StoredImportedHighlight | null;
      resolvedId: string;
      record: ReadingRecordFields;
      merged: StoredImportedHighlight;
    }> = [];
    for (const highlightIn of highlightsIn) {
      requireId(highlightIn.record_id, `Imported highlight ${highlightIn.id}`);
      const byId = getHighlightRow(db, highlightIn.id);
      const byDedupe =
        typeof highlightIn.dedupe_key === 'string' && highlightIn.dedupe_key.trim()
          ? findHighlightByDedupe(db, highlightIn.record_id, highlightIn.dedupe_key.trim())
          : null;
      if (byId && byDedupe && byId.id !== byDedupe.id) {
        throw new Error(
          `Imported highlight ${highlightIn.id} collides with existing highlight ${byDedupe.id} on dedupe_key ${highlightIn.dedupe_key}.`
        );
      }
      const existing = byId ?? byDedupe;
      const resolvedId = existing?.id ?? highlightIn.id;
      if (existing && existing.record_id !== highlightIn.record_id) {
        throw new Error(
          `Imported highlight ${resolvedId} already belongs to record ${existing.record_id}; it cannot move to ${highlightIn.record_id}.`
        );
      }
      const record = getRecordRow(db, highlightIn.record_id);
      if (!record || record.deleted_at != null) {
        throw new Error(
          `Reading record ${highlightIn.record_id} was not found (or is deleted) for highlight ${resolvedId}.`
        );
      }
      snapshots.touchHighlight(db, resolvedId);
      const merged = mergeImportedHighlight(
        existing,
        { ...highlightIn, id: resolvedId },
        now,
        { mode: 'import', batchId, fallbackSourceId: sourceId }
      );
      // Defense in depth: a transient canonical-document read failure can
      // arrive here as a document_unavailable quote-only rewrite. Existing
      // placements must never be orphaned; reject the batch atomically.
      if (
        existing &&
        existing.materialized_annotation_ids.length > 0 &&
        highlightIn.alignment != null &&
        highlightIn.alignment.status !== 'placed' &&
        (highlightIn.alignment.reasons ?? []).includes('document_unavailable')
      ) {
        throw new Error(
          `Refusing to downgrade imported highlight ${resolvedId} to quote-only (document_unavailable); its existing materialized annotations would be orphaned.`
        );
      }
      if (merged.dedupe_key !== existing?.dedupe_key) {
        const other = findHighlightByDedupe(db, merged.record_id, merged.dedupe_key);
        if (other && other.id !== resolvedId) {
          throw new Error(
            `Imported highlight ${resolvedId} would collide with highlight ${other.id} on dedupe_key ${merged.dedupe_key}.`
          );
        }
      }
      plans.push({ input: highlightIn, existing, resolvedId, record, merged });
    }

    const projectionDocHashById = new Map<string, string>(
      projectionsIn.map((p) => [p.id, p.doc_hash])
    );
    // A projection whose only purpose was a pinned highlight's (ignored)
    // incoming placement is rejected rather than applied over the reader's
    // pinned annotation.
    for (const plan of plans) {
      if (!plan.existing?.pinned_placement) continue;
      for (const annId of plan.input.materialized_annotation_ids ?? []) {
        if (
          projectionDocHashById.has(annId) &&
          !plan.merged.materialized_annotation_ids.includes(annId)
        ) {
          throw new Error(
            `Annotation projection ${annId} targets pinned imported highlight ${plan.resolvedId}; pinned placements are never overwritten by imports.`
          );
        }
      }
    }

    // Reader deletions are tombstoned and survive purge. Respect them:
    // never re-insert a hidden projection row and never leave a highlight
    // claiming a tombstoned annotation as its placement.
    const tombstonedProjectionIds = new Set<string>();
    for (const projection of projectionsIn) {
      if (isAnnotationTombstoned(db, projection.id)) {
        tombstonedProjectionIds.add(projection.id);
      }
    }
    for (const plan of plans) {
      const materialized = plan.merged.materialized_annotation_ids;
      if (materialized.length === 0) continue;
      const kept = materialized.filter((annId) => !isAnnotationTombstoned(db, annId));
      if (kept.length === materialized.length) continue;
      plan.merged.materialized_annotation_ids = kept;
      if (kept.length === 0 && plan.merged.alignment?.status === 'placed') {
        plan.merged.alignment = deletedAnnotationQuoteOnlyAlignment();
      }
    }

    // Propagate source note edits onto untouched auto-generated annotations.
    // A note is untouched when its body still equals the note the previous
    // import projected for the highlight's first segment; any differing body
    // is treated as a genuine reader edit and preserved.
    const projectionById = new Map(projectionsIn.map((p) => [p.id, p]));
    for (const plan of plans) {
      if (!plan.existing || plan.existing.materialized_annotation_ids.length === 0) continue;
      if ((plan.existing.note ?? null) === (plan.merged.note ?? null)) continue;
      const firstAnnotationId = plan.existing.materialized_annotation_ids[0];
      if (!firstAnnotationId) continue;
      if (!plan.merged.materialized_annotation_ids.includes(firstAnnotationId)) continue;
      if (isAnnotationTombstoned(db, firstAnnotationId)) continue;
      const raw = getAnnotationRaw(db, firstAnnotationId);
      if (!raw) continue;
      const previousBody =
        plan.existing.note && plan.existing.note.trim() ? plan.existing.note : null;
      const currentBody = raw.body_text == null ? null : String(raw.body_text);
      if (currentBody !== previousBody) continue;
      const projection = projectionById.get(firstAnnotationId);
      const sourceBody =
        plan.merged.note && plan.merged.note.trim() ? plan.merged.note : null;
      const nextBody = projection
        ? projection.body_text !== undefined
          ? projection.body_text
          : sourceBody
        : sourceBody;
      if (nextBody === currentBody) continue;
      snapshots.touchAnnotation(db, firstAnnotationId);
      updateAnnotationBodyFromSource(db, firstAnnotationId, raw, nextBody, now);
      const updatedRaw = getAnnotationRaw(db, firstAnnotationId);
      const entry = snapshots.annotations.get(firstAnnotationId);
      if (entry && updatedRaw) entry.after_stamp = stampOfAnnotationRow(updatedRaw);
    }

    // Insert only missing projections. An existing annotation row (reader-
    // edited, pinned, or from an earlier import) is never overwritten here;
    // untouched note-only updates were applied above. Tombstoned projections
    // are skipped so a deleted annotation is never resurrected hidden.
    let annotationsInserted = 0;
    for (const projection of projectionsIn) {
      if (tombstonedProjectionIds.has(projection.id)) continue;
      if (getAnnotationRaw(db, projection.id)) continue;
      snapshots.touchAnnotation(db, projection.id);
      applyAnnotationProjection(db, projection);
      annotationsInserted++;
      const raw = getAnnotationRaw(db, projection.id);
      const entry = snapshots.annotations.get(projection.id);
      if (entry && raw) entry.after_stamp = stampOfAnnotationRow(raw);
    }
    const touchedHighlights: StoredImportedHighlight[] = [];
    for (const plan of plans) {
      checkMaterializedLinks(db, plan.merged, plan.record, projectionDocHashById);
      const q = buildUpsertImportedHighlightRowSql(plan.merged);
      runQ(db, q.sql, q.params);
      const entry = snapshots.highlights.get(plan.resolvedId);
      if (entry) entry.after_stamp = stampOf(plan.merged);
      touchedHighlights.push(plan.merged);
    }
    const referenced = new Set(touchedHighlights.flatMap((h) => h.materialized_annotation_ids));
    for (const projection of projectionsIn) {
      if (tombstonedProjectionIds.has(projection.id)) continue;
      if (!referenced.has(projection.id)) {
        throw new Error(
          `Annotation projection ${projection.id} is not referenced by any imported highlight in batch ${batchId}.`
        );
      }
    }

    const highlightsPlaced = touchedHighlights.filter(
      (h) => h.alignment?.status === 'placed'
    ).length;
    const highlightsNeedsReview = touchedHighlights.filter(
      (h) => h.alignment?.status === 'needs_review'
    ).length;
    const highlightsQuoteOnly = touchedHighlights.filter(
      (h) => h.alignment?.status === 'quote_only'
    ).length;
    const summary = {
      ...(input.summary ?? {}),
      reading_records_upserted: recordsIn.length,
      imported_highlights_upserted: touchedHighlights.length,
      annotations_materialized: annotationsInserted,
      highlights_placed: highlightsPlaced,
      highlights_needs_review: highlightsNeedsReview,
      highlights_quote_only: highlightsQuoteOnly,
    };
    const insertQ = buildInsertImportBatchSql({
      id: batchId,
      source_id: sourceId,
      created_at: now,
      summary,
      undo_snapshot: snapshots.toSnapshot(batchId),
    });
    runQ(db, insertQ.sql, insertQ.params);

    return {
      batch_id: batchId,
      duplicate: false,
      import_source_id: sourceId,
      reading_records_upserted: recordsIn.length,
      imported_highlights_upserted: touchedHighlights.length,
      annotations_materialized: annotationsInserted,
      highlights_placed: highlightsPlaced,
    } satisfies ReadingImportCommitResult;
  });
}

// --- Undo ---

export function undoReadingImport(
  db: ReadingImportDb,
  batchIdInput: string,
  nowArg?: number
): ReadingImportUndoResult {
  const batchId = requireId(batchIdInput, 'undoReadingImport');
  const now = finiteOrNow(nowArg, Date.now());
  return db.transaction(() => {
    const batchQ = buildGetImportBatchSql(batchId, true);
    const batchRow = queryOne(db, batchQ.sql, batchQ.params);
    if (!batchRow) throw new Error(`Unknown import batch: ${batchId}`);
    const batch = mapRowToImportBatch(batchRow);
    if (batch.undone_at != null) {
      return {
        batch_id: batchId,
        already_undone: true,
        conflicts: [],
        restored_annotations: 0,
        restored_imported_highlights: 0,
        restored_reading_records: 0,
        restored_import_source: false,
      } satisfies ReadingImportUndoResult;
    }
    const snapshot = batch.undo_snapshot;
    if (!snapshot || snapshot.version !== 1) {
      throw new Error(`Import batch ${batchId} has no readable undo snapshot.`);
    }
    const conflicts: ReadingImportUndoConflict[] = [];

    // -- Annotation/highlight undo decisions --
    // Decisions are computed for both entity kinds before anything is
    // applied, so no highlight can end up pointing at an annotation this
    // undo deletes or reverts, and no annotation a surviving highlight
    // references is touched:
    // - A highlight that the batch updated is only restored when every
    //   annotation its before-image references will still exist afterwards;
    //   otherwise it is skipped with materialized_annotation_missing and
    //   keeps its current (later) state.
    // - An annotation is never deleted/restored when a highlight that
    //   survives this undo (later-edited, or untouched) references it.
    const highlightDisposition = new Map<string, 'delete' | 'restore' | 'skip'>();
    for (const entry of snapshot.imported_highlights) {
      const current = getHighlightRow(db, entry.id);
      if (entry.before == null) {
        highlightDisposition.set(
          entry.id,
          !current || stampOf(current) === entry.after_stamp ? 'delete' : 'skip'
        );
      } else {
        highlightDisposition.set(
          entry.id,
          current && stampOf(current) === entry.after_stamp ? 'restore' : 'skip'
        );
      }
    }

    type AnnDisposition = 'delete' | 'restore' | 'skip' | 'gone';
    const annDisposition = new Map<string, AnnDisposition>();
    const annSnapshotById = new Map(snapshot.annotations.map((e) => [e.id, e]));
    for (const entry of snapshot.annotations) {
      const current = getAnnotationRaw(db, entry.id);
      if (entry.before == null) {
        if (!current) annDisposition.set(entry.id, 'gone');
        else if (stampOfAnnotationRow(current) !== entry.after_stamp) {
          annDisposition.set(entry.id, 'skip');
          conflicts.push({ entity: 'annotation', id: entry.id, reason: 'modified_after_batch' });
        } else annDisposition.set(entry.id, 'delete');
      } else if (!current) {
        annDisposition.set(entry.id, 'skip');
        conflicts.push({ entity: 'annotation', id: entry.id, reason: 'deleted_after_batch' });
      } else if (stampOfAnnotationRow(current) !== entry.after_stamp) {
        annDisposition.set(entry.id, 'skip');
        conflicts.push({ entity: 'annotation', id: entry.id, reason: 'modified_after_batch' });
      } else {
        annDisposition.set(entry.id, 'restore');
      }
    }

    const allHighlightRows = db
      .query('SELECT * FROM imported_highlights')
      .map(mapRowToImportedHighlight);
    const protectedRefsPrelim = new Set<string>();
    for (const row of allHighlightRows) {
      const d = highlightDisposition.get(row.id);
      if (d === 'skip' || d === undefined) {
        for (const annId of row.materialized_annotation_ids) protectedRefsPrelim.add(annId);
      }
    }

    // Downgrade highlight restores whose before-image annotations will not
    // exist after this undo (already gone, or deleted by this undo).
    const hlConflictMarked = new Set<string>();
    for (const entry of snapshot.imported_highlights) {
      if (highlightDisposition.get(entry.id) !== 'restore' || !entry.before) continue;
      const missing = entry.before.materialized_annotation_ids.filter((annId) => {
        // A tombstoned annotation is hidden from every reader query even if
        // its row still exists; never restore a highlight claiming one.
        if (isAnnotationTombstoned(db, annId)) return true;
        const annEntry = annSnapshotById.get(annId);
        if (!annEntry) return !getAnnotationRaw(db, annId);
        const aDisp = annDisposition.get(annId);
        if (annEntry.before == null) {
          return aDisp === 'gone' || (aDisp === 'delete' && !protectedRefsPrelim.has(annId));
        }
        return aDisp === 'skip' && !getAnnotationRaw(db, annId);
      });
      if (missing.length > 0) {
        highlightDisposition.set(entry.id, 'skip');
        hlConflictMarked.add(entry.id);
        conflicts.push({
          entity: 'imported_highlight',
          id: entry.id,
          reason: 'materialized_annotation_missing',
        });
      }
    }

    const protectedRefs = new Set<string>();
    const restoreRefs = new Set<string>();
    for (const row of allHighlightRows) {
      const d = highlightDisposition.get(row.id);
      if (d === 'skip' || d === undefined) {
        for (const annId of row.materialized_annotation_ids) protectedRefs.add(annId);
      } else if (d === 'restore') {
        const entry = snapshot.imported_highlights.find((e) => e.id === row.id);
        for (const annId of entry?.before?.materialized_annotation_ids ?? []) restoreRefs.add(annId);
      }
    }
    for (const entry of snapshot.annotations) {
      const d = annDisposition.get(entry.id);
      if (d === 'delete' && (protectedRefs.has(entry.id) || restoreRefs.has(entry.id))) {
        annDisposition.set(entry.id, 'skip');
        conflicts.push({ entity: 'annotation', id: entry.id, reason: 'referenced_by_highlight' });
      } else if (d === 'restore' && protectedRefs.has(entry.id)) {
        annDisposition.set(entry.id, 'skip');
        conflicts.push({ entity: 'annotation', id: entry.id, reason: 'referenced_by_highlight' });
      }
    }

    let restoredAnnotations = 0;
    for (const entry of snapshot.annotations) {
      const d = annDisposition.get(entry.id);
      if (d === 'delete') {
        if (!getAnnotationRaw(db, entry.id)) continue;
        deleteAnnotationRows(db, entry.id);
        restoredAnnotations++;
      } else if (d === 'restore' && entry.before) {
        restoreAnnotationRaw(db, entry.before, entry.before_anchor);
        restoredAnnotations++;
      }
    }

    let restoredHighlights = 0;
    for (const entry of snapshot.imported_highlights) {
      const d = highlightDisposition.get(entry.id);
      const current = getHighlightRow(db, entry.id);
      if (entry.before == null) {
        if (d === 'delete') {
          if (!current) continue;
          const q = buildDeleteImportedHighlightRowSql(entry.id);
          runQ(db, q.sql, q.params);
          restoredHighlights++;
        } else if (d === 'skip' && current) {
          conflicts.push({ entity: 'imported_highlight', id: entry.id, reason: 'modified_after_batch' });
        }
      } else {
        if (d === 'restore') {
          const q = buildUpsertImportedHighlightRowSql(entry.before);
          runQ(db, q.sql, q.params);
          restoredHighlights++;
        } else if (d === 'skip' && !hlConflictMarked.has(entry.id)) {
          conflicts.push({
            entity: 'imported_highlight',
            id: entry.id,
            reason: current ? 'modified_after_batch' : 'deleted_after_batch',
          });
        }
      }
    }
    let restoredRecords = 0;
    for (const entry of snapshot.reading_records) {
      const current = getRecordRow(db, entry.id);
      if (entry.before == null) {
        if (!current) continue;
        if (stampOf(current) !== entry.after_stamp) {
          conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'modified_after_batch' });
          continue;
        }
        const remaining = queryOne(
          db,
          'SELECT COUNT(*) AS n FROM imported_highlights WHERE record_id = ?',
          [entry.id]
        );
        if (Number(remaining?.n ?? 0) > 0) {
          conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'has_highlights_after_batch' });
          continue;
        }
        const q = buildDeleteReadingRecordRowSql(entry.id);
        runQ(db, q.sql, q.params);
        restoredRecords++;
      } else {
        if (!current) {
          conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'deleted_after_batch' });
          continue;
        }
        if (stampOf(current) !== entry.after_stamp) {
          conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'modified_after_batch' });
          continue;
        }
        // Restoring a link could collide with a record linked after the batch.
        const beforeLink = entry.before.linked_doc_hash;
        if (beforeLink && beforeLink !== current.linked_doc_hash) {
          const ownerQ = buildGetReadingRecordByDocumentHashSql(beforeLink);
          const owner = queryOne(db, ownerQ.sql, ownerQ.params);
          if (owner && String(owner.id) !== entry.id && String(owner.id) !== current.id) {
            conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'referenced_after_batch' });
            continue;
          }
        }
        const q = buildUpsertReadingRecordRowSql(entry.before);
        runQ(db, q.sql, q.params);
        restoredRecords++;
      }
    }

    let restoredSource = false;
    const sourceEntry = snapshot.import_source;
    if (sourceEntry) {
      const current = getSourceRow(db, sourceEntry.id);
      if (sourceEntry.before == null) {
        if (current) {
          if (stampOf(current) !== sourceEntry.after_stamp) {
            conflicts.push({ entity: 'import_source', id: sourceEntry.id, reason: 'modified_after_batch' });
          } else {
            const refs = queryOne(
              db,
              `SELECT
                 (SELECT COUNT(*) FROM imported_highlights WHERE import_source_id = ?) +
                 (SELECT COUNT(*) FROM reading_records WHERE import_source_id = ?) AS n`,
              [sourceEntry.id, sourceEntry.id]
            );
            if (Number(refs?.n ?? 0) > 0) {
              conflicts.push({ entity: 'import_source', id: sourceEntry.id, reason: 'referenced_after_batch' });
            } else {
              const q = buildDeleteImportSourceRowSql(sourceEntry.id);
              runQ(db, q.sql, q.params);
              restoredSource = true;
            }
          }
        }
      } else if (!current) {
        conflicts.push({ entity: 'import_source', id: sourceEntry.id, reason: 'deleted_after_batch' });
      } else if (stampOf(current) !== sourceEntry.after_stamp) {
        conflicts.push({ entity: 'import_source', id: sourceEntry.id, reason: 'modified_after_batch' });
      } else {
        const q = buildUpsertImportSourceRowSql(sourceEntry.before);
        runQ(db, q.sql, q.params);
        restoredSource = true;
      }
    }

    const markQ = buildMarkImportBatchUndoneSql(batchId, now);
    runQ(db, markQ.sql, markQ.params);
    return {
      batch_id: batchId,
      already_undone: false,
      conflicts,
      restored_annotations: restoredAnnotations,
      restored_imported_highlights: restoredHighlights,
      restored_reading_records: restoredRecords,
      restored_import_source: restoredSource,
    } satisfies ReadingImportUndoResult;
  });
}

// --- Standalone record/highlight operations ---

export function getStoredReadingRecord(
  db: ReadingImportDb,
  input: GetReadingRecordInput
): StoredReadingRecord | null {
  const q = buildGetReadingRecordSql(input.id, Boolean(input.include_deleted));
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToStoredReadingRecord(row) : null;
}

export function listReadingRecords(
  db: ReadingImportDb,
  input: ListReadingRecordsInput = {}
): StoredReadingRecord[] {
  const q = buildListReadingRecordsSql(Boolean(input.include_deleted));
  return db.query(q.sql, q.params).map(mapRowToStoredReadingRecord);
}

export function upsertReadingRecord(
  db: ReadingImportDb,
  input: ReadingRecordInput,
  nowArg?: number
): StoredReadingRecord {
  const now = finiteOrNow(nowArg, Date.now());
  const id = requireId(input?.id, 'Reading record');
  return db.transaction(() => {
    const merged = mergeReadingRecord(getRecordRow(db, id), input, now, null);
    checkLinkedDocFree(db, merged.linked_doc_hash, merged.id);
    const q = buildUpsertReadingRecordRowSql(merged);
    runQ(db, q.sql, q.params);
    return getStoredReadingRecord(db, { id }) as StoredReadingRecord;
  });
}

export function deleteReadingRecord(
  db: ReadingImportDb,
  idInput: string,
  nowArg?: number
): { ok: true; deleted: boolean } {
  const now = finiteOrNow(nowArg, Date.now());
  const id = requireId(idInput, 'deleteReadingRecord');
  return db.transaction(() => {
    const row = getRecordRow(db, id);
    if (!row) return { ok: true, deleted: false };
    if (row.deleted_at != null) return { ok: true, deleted: true };
    const q = buildSoftDeleteReadingRecordSql(id, now, newHlc(now));
    runQ(db, q.sql, q.params);
    return { ok: true, deleted: true };
  });
}

export function restoreReadingRecord(
  db: ReadingImportDb,
  idInput: string,
  nowArg?: number
): StoredReadingRecord | null {
  const now = finiteOrNow(nowArg, Date.now());
  const id = requireId(idInput, 'restoreReadingRecord');
  return db.transaction(() => {
    const row = getRecordRow(db, id);
    if (!row) return null;
    if (row.deleted_at != null) {
      // Restoring re-activates the partial-unique link; check it is still free.
      checkLinkedDocFree(db, row.linked_doc_hash, id);
      const q = buildRestoreReadingRecordSql(id, now, newHlc(now));
      runQ(db, q.sql, q.params);
    }
    return getStoredReadingRecord(db, { id });
  });
}

export function getReadingRecordByDocumentHash(
  db: ReadingImportDb,
  linkedDocHash: string
): StoredReadingRecord | null {
  const q = buildGetReadingRecordByDocumentHashSql(linkedDocHash);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToStoredReadingRecord(row) : null;
}

export function linkReadingRecordToDocument(
  db: ReadingImportDb,
  recordIdInput: string,
  linkedDocHashInput: string,
  nowArg?: number
): StoredReadingRecord {
  const now = finiteOrNow(nowArg, Date.now());
  const recordId = requireId(recordIdInput, 'linkReadingRecordToDocument');
  const linkedDocHash = requireId(linkedDocHashInput, 'linkReadingRecordToDocument');
  if (recordId === 'reading:unsorted') {
    throw new Error(
      'Reading record reading:unsorted is the built-in unsorted bucket and cannot be linked to a document.'
    );
  }
  return db.transaction(() => {
    const row = getRecordRow(db, recordId);
    if (!row || row.deleted_at != null) {
      throw new Error(`Reading record ${recordId} was not found (or is deleted).`);
    }
    checkLinkedDocFree(db, linkedDocHash, recordId);
    const merged: ReadingRecordFields = {
      ...row,
      linked_doc_hash: linkedDocHash,
      updated_at: now,
      hlc: newHlc(now),
    };
    const q = buildUpsertReadingRecordRowSql(merged);
    runQ(db, q.sql, q.params);
    return getStoredReadingRecord(db, { id: recordId }) as StoredReadingRecord;
  });
}

export function unlinkReadingRecordFromDocument(
  db: ReadingImportDb,
  recordIdInput: string,
  nowArg?: number
): StoredReadingRecord {
  const now = finiteOrNow(nowArg, Date.now());
  const recordId = requireId(recordIdInput, 'unlinkReadingRecordFromDocument');
  return db.transaction(() => {
    const row = getRecordRow(db, recordId);
    if (!row || row.deleted_at != null) {
      throw new Error(`Reading record ${recordId} was not found (or is deleted).`);
    }
    const merged: ReadingRecordFields = {
      ...row,
      linked_doc_hash: null,
      updated_at: now,
      hlc: newHlc(now),
    };
    const q = buildUpsertReadingRecordRowSql(merged);
    runQ(db, q.sql, q.params);
    return getStoredReadingRecord(db, { id: recordId, include_deleted: true }) as StoredReadingRecord;
  });
}

export function listImportedHighlights(
  db: ReadingImportDb,
  recordId: string
): StoredImportedHighlight[] {
  const record = getRecordRow(db, recordId);
  if (!record || record.deleted_at != null) return [];
  const q = buildListImportedHighlightsSql(recordId);
  return db.query(q.sql, q.params).map(mapRowToImportedHighlight);
}

export function getImportedHighlight(
  db: ReadingImportDb,
  id: string
): StoredImportedHighlight | null {
  return getHighlightRow(db, id);
}

export function upsertImportedHighlight(
  db: ReadingImportDb,
  input: ImportedHighlightInput,
  nowArg?: number
): StoredImportedHighlight {
  const now = finiteOrNow(nowArg, Date.now());
  requireId(input?.id, 'Imported highlight');
  requireId(input?.record_id, 'Imported highlight');
  return db.transaction(() => {
    const byId = getHighlightRow(db, input.id);
    const byDedupe =
      typeof input.dedupe_key === 'string' && input.dedupe_key.trim()
        ? findHighlightByDedupe(db, input.record_id, input.dedupe_key.trim())
        : null;
    if (byId && byDedupe && byId.id !== byDedupe.id) {
      throw new Error(
        `Imported highlight ${input.id} collides with existing highlight ${byDedupe.id} on dedupe_key ${input.dedupe_key}.`
      );
    }
    const existing = byId ?? byDedupe;
    const resolvedId = existing?.id ?? input.id;
    if (existing && existing.record_id !== input.record_id) {
      throw new Error(
        `Imported highlight ${resolvedId} already belongs to record ${existing.record_id}; it cannot move to ${input.record_id}.`
      );
    }
    const record = getRecordRow(db, input.record_id);
    if (!record || record.deleted_at != null) {
      throw new Error(
        `Reading record ${input.record_id} was not found (or is deleted) for highlight ${resolvedId}.`
      );
    }
    const merged = mergeImportedHighlight(existing, { ...input, id: resolvedId }, now, {
      mode: 'direct',
      batchId: null,
      fallbackSourceId: null,
    });
    if (merged.dedupe_key !== existing?.dedupe_key) {
      const other = findHighlightByDedupe(db, merged.record_id, merged.dedupe_key);
      if (other && other.id !== resolvedId) {
        throw new Error(
          `Imported highlight ${resolvedId} would collide with highlight ${other.id} on dedupe_key ${merged.dedupe_key}.`
        );
      }
    }
    checkMaterializedLinks(db, merged, record, new Map());
    const q = buildUpsertImportedHighlightRowSql(merged);
    runQ(db, q.sql, q.params);
    return getHighlightRow(db, resolvedId) as StoredImportedHighlight;
  });
}

export function listImportSources(db: ReadingImportDb): StoredImportSource[] {
  return db.query(SQL_LIST_IMPORT_SOURCES).map(mapRowToImportSource);
}

export function listImportBatches(
  db: ReadingImportDb,
  sourceId?: string
): StoredImportBatch[] {
  const q = buildListImportBatchesSql(sourceId);
  return db.query(q.sql, q.params).map(mapRowToImportBatch);
}

export function getImportBatch(db: ReadingImportDb, id: string): StoredImportBatch | null {
  const q = buildGetImportBatchSql(id, true);
  const row = queryOne(db, q.sql, q.params);
  return row ? mapRowToImportBatch(row) : null;
}