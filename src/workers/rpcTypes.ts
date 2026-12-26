import type { CoverRecord } from '../core/librarySync/records';
import type { ReactionOp } from '../core/reactionCrdt';
import type { Annotation, CanonicalDocument, ResolvedPiece } from '../core/types';
import type { LibraryOperation } from './librarySyncStorage';

export type StorageMode = 'opfs' | 'memory';

export type StorageReason = 'locked_by_another_tab' | 'opfs_unavailable' | 'init_error';

export interface StorageStatus {
  storageMode: StorageMode;
  /** Why the session is temporary; absent in 'opfs' mode. */
  storageReason?: StorageReason;
}

/** Fired on `window` just before storage is released, so pending writes can be sent first. */
export const BEFORE_STORAGE_RELEASE = 'marge:before-storage-release';

export interface RpcRequest<M extends string = string, P = unknown> {
  id: string;
  method: M;
  params: P;
}

export interface RpcErrorPayload {
  message: string;
  stack?: string;
}

export type RpcResponse<R = unknown> =
  | { id: string; ok: true; result: R }
  | { id: string; ok: false; error: RpcErrorPayload };

export interface DocumentMetaInput {
  cts_hash: string;
  title: string;
  opfs_cts_path: string;
  total_blocks: number;
  shingle_signature: number[];
  created_at?: number;
  /** Set only for a book bundled with the app. */
  sample_id?: string;
  /** Set for a manuscript received from a circle host. It is not the reader's to sync. */
  from_circle?: boolean;
}

/** EPUB facts recorded per book. Progress is not part of this. */
export interface DocumentMetaFieldsInput {
  cts_hash: string;
  author?: string | null;
  language?: string | null;
  cover_asset_id?: string | null;
  /** The reader made this change, rather than an import. */
  edited?: boolean;
}

export interface UpdateReadingStatsInput {
  cts_hash: string;
  progress_pct: number;
  /** Set by the storage worker; callers never supply it. */
  now?: number;
}

/** One flush of reading time, attributed to a local calendar day. */
export interface RecordReadingActivityInput {
  /** Local day as `YYYY-MM-DD`. */
  day_key: string;
  seconds_delta: number;
  blocks_delta: number;
}

/** The shelf's calm daily-streak strip. */
export interface ReadingStats {
  currentStreak: number;
  longestStreak: number;
  totalSeconds: number;
  booksFinished: number;
  todaySeconds: number;
}

export interface StoredDocumentWithProgress {
  cts_hash: string;
  title: string;
  opfs_cts_path: string;
  total_blocks: number;
  shingle_signature: number[];
  created_at: number;
  high_water_block: number;
  high_water_offset: number;
  progress_updated_at: number;
  sample_id?: string;
  author: string | null;
  language: string | null;
  cover_asset_id: string | null;
  /** Reader's char-weighted percent, 0..100. Null until the reader has saved a position. */
  progress_pct: number | null;
  finished_at: number | null;
  last_opened_at: number | null;
}

/** What a purge erased, and the files the caller must now remove. */
export interface DocumentPurgeResult {
  /** False when there was no removal to finish (restored, re-imported, or never removed). */
  purged: boolean;
  audio_paths: string[];
  opfs_cts_path: string | null;
}

export interface UpdateProgressInput {
  cts_hash: string;
  high_water_block: number;
  high_water_offset: number;
  force?: boolean;
}

export interface StoredReadingPosition {
  cts_hash: string;
  chapter_index: number;
  block_index: number;
  chapter_ratio: number;
}

export interface SaveAnnotationInput extends Annotation {
  sync_status?: 'local' | 'synced' | 'pending';
  local_doc_hash?: string;
  local_block_index?: number;
  local_start_offset?: number;
  local_end_offset?: number;
  local_continuation?: ResolvedPiece[];
  resolution_status?: 'exact' | 'fuzzy' | 'orphaned';
}

export interface GetVisibleAnnotationsInput {
  local_doc_hash: string;
  group_id: string;
  current_user_id: string;
  start_block: number;
  end_block: number;
  debrief_mode?: boolean;
  /**
   * The reader's whole margin, not only this circle's: also their personal notes, their own notes
   * from any circle, and every note of the archived circles named here.
   */
  whole_margin?: { own_ids: string[]; kept_group_ids: string[] };
}

export interface VisibleAnnotation extends Annotation {
  sync_status: string;
  local_doc_hash: string;
  local_block_index: number;
  local_start_offset: number;
  local_end_offset: number;
  local_continuation?: ResolvedPiece[];
  resolution_status: 'exact' | 'fuzzy' | 'orphaned';
}

export interface GetBookNotebookInput {
  local_doc_hash: string;
  viewer_ids: string[];
  debrief?: boolean;
}

export interface ListAllNotesInput {
  viewer_ids: string[];
  debrief?: boolean;
}

export interface CountHiddenAnnotationsInput {
  local_doc_hash: string;
  viewer_ids: string[];
}

export interface CountVisibleByDocInput {
  viewer_ids: string[];
}

/** A visible note plus the title and author of the book it belongs to. */
export interface NotebookAnnotation extends VisibleAnnotation {
  doc_title: string;
  doc_author: string | null;
}

export interface GetUpcomingVoicePrefetchInput {
  local_doc_hash: string;
  group_id: string;
  lookahead_blocks?: number;
}

export interface VoicePrefetchItem {
  annotation_id: string;
  local_block_index: number;
  audio_remote_url: string;
}

export interface MarkAudioCachedInput {
  annotation_id: string;
  audio_opfs_path: string;
}

export interface GetChapterHotspotsInput {
  local_doc_hash: string;
  group_id: string;
  start_block: number;
  end_block: number;
  limit?: number;
}

export interface ChapterHotspot {
  local_block_index: number;
  distinct_authors: number;
  annotation_count: number;
}

export interface OutboxEntry {
  id: string;
  group_id: string;
  annotation_id: string;
  op_type: 'upsert' | 'delete';
  payload_json: string;
  attempts: number;
  next_retry_at: number;
  created_at: number;
  /** Monotonic local enqueue order; the drainer orders by this, not created_at. */
  enqueue_seq: number;
}

export interface EnqueueOutboxInput {
  id?: string;
  group_id: string;
  annotation_id: string;
  op_type: 'upsert' | 'delete';
  payload_json: string;
  created_at?: number;
}

export interface SearchHit {
  kind: 'block' | 'note';
  cts_hash: string;
  doc_title: string;
  block_index: number;
  chapter_index?: number;
  annotation_id?: string;
  author_id?: string;
  snippet: string;
}

export interface IndexBlockInput {
  block_index: number;
  chapter_index: number;
  text: string;
}

export interface ToggleReactionInput {
  annotation_id: string;
  user_id: string;
  emoji: string;
  hlc: string;
  updated_at: number;
}

export interface TelemetryEntry {
  cts_hash: string;
  block_index: number;
  dwell_ms: number;
  reread_count: number;
  updated_at: number;
}

export interface StoredDeviceIdentity {
  id: string;
  public_jwk: JsonWebKey;
  private_jwk: JsonWebKey;
  fingerprint: string;
  created_at: number;
}

export interface PassageLink {
  id: string;
  from_doc_hash: string;
  from_block_index: number;
  from_exact: string;
  to_doc_hash: string;
  to_block_index: number;
  to_exact: string;
  note?: string;
  created_at: number;
}

export interface VaultConfig {
  vault_id: string;
  key_b64: string;
  last_seq: number;
  updated_at: number;
}

/** A ribbon the reader placed on a block. One per block per book. */
export interface Bookmark {
  id: string;
  cts_hash: string;
  block_index: number;
  chapter_index: number;
  chapter_title: string | null;
  snippet: string;
  created_at: number;
}

/** A reader-made collection shown as a chip on the library shelf. */
export interface Shelf {
  id: string;
  name: string;
  created_at: number;
}

export interface ToggleBookmarkInput {
  cts_hash: string;
  block_index: number;
  chapter_index: number;
  chapter_title?: string | null;
  snippet: string;
}

/**
 * The personal (non-syncing) margin's group id, mirroring DEFAULT_GROUP_ID in
 * ui/readerHelpers.ts. Duplicated here because workers must not import the UI.
 * Imported-highlight materializations are ordinary annotations in this group,
 * so the existing Notebook / All Notes queries see them and group sync never
 * ships them.
 */
export const PERSONAL_GROUP_ID = 'local-circle';

// --- Companion reading records & imports (schema v8) ---
//
// The storage worker is a dumb transactional store for this feature: the
// UI/import service parses exports and runs alignment (src/core/readingImport)
// and passes prepared plans in. No source secrets are ever stored here.

export type ReadingRecordStatus =
  | 'reading'
  | 'finished'
  | 'not_started'
  | 'paused'
  | 'abandoned'
  | 'unknown';

/** Source-side progress (e.g. Kindle location). NEVER the in-app reading position. */
export interface SourceProgress {
  /** 0..1 when the source supplied a fraction, as in ParsedBook.progress. */
  progress?: number;
  location?: string;
  location_start?: number;
  location_end?: number;
  page?: string;
  /** Source timestamp (ISO or raw source string), preserved verbatim. */
  source_updated_at?: string;
  [key: string]: unknown;
}

/**
 * Patch semantics for the direct record/highlight upserts: a field left
 * undefined keeps the stored value (or the default on insert); an explicit
 * null clears a nullable field; any other value replaces it. Batch imports
 * are stricter for existing records (see mergeReadingRecord in
 * readingImportStorage.ts): reader fields survive, identifiers merge
 * missing-key-only, and links can only be filled, never changed.
 */
export interface ReadingRecordInput {
  id: string;
  /** Required on insert; on update an empty/null title keeps the stored one. */
  title?: string | null;
  author?: string | null;
  identifiers?: Record<string, string> | null;
  linked_doc_hash?: string | null;
  cover_asset_id?: string | null;
  cover_style?: Record<string, unknown> | null;
  status?: string | null;
  source_progress?: SourceProgress | null;
  import_source_id?: string | null;
  created_at?: number;
  updated_at?: number;
  hlc?: string | null;
}

/** The reading_records columns, exactly as stored. */
export interface ReadingRecordFields {
  id: string;
  title: string;
  author: string | null;
  identifiers: Record<string, string> | null;
  linked_doc_hash: string | null;
  cover_asset_id: string | null;
  cover_style: Record<string, unknown> | null;
  status: string;
  source_progress: SourceProgress | null;
  import_source_id: string | null;
  created_at: number;
  updated_at: number;
  hlc: string | null;
  deleted_at: number | null;
}

export interface StoredReadingRecord extends ReadingRecordFields {
  highlight_count: number;
  /** Highlights with at least one materialized annotation. */
  placed_highlight_count: number;
  linked_document_title: string | null;
  /** False when the linked document is missing or tombstoned (soft-deleted). */
  linked_document_available: boolean;
}

export interface ImportSourceInput {
  id: string;
  kind: string;
  label?: string | null;
  /** Non-secret opaque source metadata (no tokens/credentials). */
  metadata?: Record<string, unknown> | null;
  /** Non-secret import cursor (e.g. last export position), opaque to storage. */
  cursor?: Record<string, unknown> | null;
  created_at?: number;
  updated_at?: number;
  hlc?: string | null;
}

export interface StoredImportSource {
  id: string;
  kind: string;
  label: string | null;
  metadata: Record<string, unknown> | null;
  cursor: Record<string, unknown> | null;
  created_at: number;
  updated_at: number;
  hlc: string | null;
}

export type ImportedHighlightKind = 'highlight' | 'note' | 'bookmark';

export type ImportedHighlightAlignmentStatus = 'placed' | 'needs_review' | 'quote_only';
export type ImportedHighlightAlignmentMethod = 'exact' | 'fuzzy' | 'none';

/** One placed segment; structurally the core alignment's AlignedSegment. */
export interface ImportedHighlightAlignmentSegment {
  block_index: number;
  start_offset: number;
  end_offset: number;
  text?: string;
  normalizedText?: string;
  method: 'exact' | 'fuzzy';
  confidence: number;
  quote_start?: number;
  quote_end?: number;
}

/** Alignment outcome as prepared by the UI/core layer; stored as JSON. */
export interface ImportedHighlightAlignment {
  status: ImportedHighlightAlignmentStatus;
  method: ImportedHighlightAlignmentMethod;
  confidence: number;
  segments: ImportedHighlightAlignmentSegment[];
  alternatives?: Array<{
    segments: ImportedHighlightAlignmentSegment[];
    method: 'exact' | 'fuzzy';
    confidence: number;
  }>;
  reasons?: string[];
  occurrenceCount?: number;
}

export interface ImportedHighlightInput {
  id: string;
  record_id: string;
  import_source_id?: string | null;
  /** Provenance override; commitReadingImport stamps its own batch id. */
  batch_id?: string | null;
  external_key?: string | null;
  /** Required on insert; within a record this is the dedupe identity. */
  dedupe_key?: string | null;
  kind?: string | null;
  quote?: string | null;
  note?: string | null;
  location?: string | null;
  location_start?: number | null;
  location_end?: number | null;
  page?: string | null;
  chapter?: string | null;
  color?: string | null;
  source_created_at?: string | null;
  source_updated_at?: string | null;
  provenance?: Record<string, unknown> | null;
  alignment?: ImportedHighlightAlignment | null;
  materialized_annotation_ids?: string[];
  pinned_placement?: boolean;
  user_edited_fields?: string[];
  source_removed?: boolean;
  created_at?: number;
  updated_at?: number;
  hlc?: string | null;
}

/** The imported_highlights columns, exactly as stored. */
export interface StoredImportedHighlight {
  id: string;
  record_id: string;
  import_source_id: string | null;
  batch_id: string | null;
  external_key: string | null;
  dedupe_key: string;
  kind: string;
  quote: string | null;
  note: string | null;
  location: string | null;
  location_start: number | null;
  location_end: number | null;
  page: string | null;
  chapter: string | null;
  color: string | null;
  source_created_at: string | null;
  source_updated_at: string | null;
  provenance: Record<string, unknown> | null;
  alignment: ImportedHighlightAlignment | null;
  materialized_annotation_ids: string[];
  pinned_placement: boolean;
  user_edited_fields: string[];
  source_removed_at: number | null;
  created_at: number;
  updated_at: number;
  hlc: string | null;
}

export interface ImportBatchSummary {
  reading_records_upserted?: number;
  imported_highlights_upserted?: number;
  annotations_materialized?: number;
  highlights_placed?: number;
  [key: string]: unknown;
}

export interface StoredImportBatch {
  id: string;
  source_id: string | null;
  created_at: number;
  undone_at: number | null;
  summary: ImportBatchSummary | null;
  /** True when an undo snapshot is stored (list calls omit the snapshot itself). */
  has_undo_snapshot: boolean;
  undo_snapshot: ReadingImportUndoSnapshot | null;
}

interface ReadingImportUndoEntry<T> {
  id: string;
  /** Full pre-batch row, or null when the batch created the row. */
  before: T | null;
  /** Version stamp (updated_at|hlc) of the row as the batch left it. */
  after_stamp: string;
}

export interface ReadingImportUndoSnapshot {
  version: 1;
  batch_id: string;
  import_source: (ReadingImportUndoEntry<StoredImportSource> & { id: string }) | null;
  reading_records: Array<ReadingImportUndoEntry<ReadingRecordFields>>;
  imported_highlights: Array<ReadingImportUndoEntry<StoredImportedHighlight>>;
  /** Raw annotations/local_resolved_anchors rows, restored verbatim on undo. */
  annotations: Array<{
    id: string;
    before: Record<string, unknown> | null;
    before_anchor: Record<string, unknown> | null;
    after_stamp: string;
  }>;
}

/**
 * One prepared, atomic import. The UI parses/aligns/merges beforehand; the
 * worker only validates, snapshots before-images, and writes.
 * annotation_projections are ordinary personal-group Annotation rows (with
 * anchors) that materialize placed highlights; every projection must be
 * referenced by a highlight's materialized_annotation_ids, and every such id
 * must be a projection or an already-stored annotation. Imports never
 * overwrite an existing annotation row or a pinned highlight's placement:
 * existing rows are referenced as-is (first writer wins), and a projection
 * aimed at a pinned highlight's incoming placement is rejected.
 */
export interface CommitReadingImportInput {
  batch_id: string;
  source?: ImportSourceInput | null;
  summary?: ImportBatchSummary | null;
  reading_records?: ReadingRecordInput[];
  imported_highlights?: ImportedHighlightInput[];
  annotation_projections?: SaveAnnotationInput[];
  /** Clock injection for tests; normally omitted (worker wall clock). */
  now?: number;
}

export interface ReadingImportCommitResult {
  batch_id: string;
  /** True when this batch id was already committed; nothing was re-applied. */
  duplicate: boolean;
  import_source_id: string | null;
  reading_records_upserted: number;
  imported_highlights_upserted: number;
  annotations_materialized: number;
  highlights_placed: number;
}

export type ReadingImportUndoConflictReason =
  | 'modified_after_batch'
  | 'deleted_after_batch'
  | 'referenced_by_highlight'
  | 'has_highlights_after_batch'
  | 'referenced_after_batch'
  | 'materialized_annotation_missing';

export interface ReadingImportUndoConflict {
  entity: 'reading_record' | 'imported_highlight' | 'annotation' | 'import_source';
  id: string;
  reason: ReadingImportUndoConflictReason;
}

export interface ReadingImportUndoResult {
  batch_id: string;
  /** True when the batch was already undone; the call changed nothing. */
  already_undone: boolean;
  conflicts: ReadingImportUndoConflict[];
  restored_annotations: number;
  restored_imported_highlights: number;
  restored_reading_records: number;
  restored_import_source: boolean;
}

export interface ListReadingRecordsInput {
  include_deleted?: boolean;
}

export interface GetReadingRecordInput {
  id: string;
  include_deleted?: boolean;
}
export interface StorageRpcMap {
  init: {
    params: undefined;
    result: StorageStatus;
  };
  getStorageStatus: {
    params: undefined;
    result: StorageStatus;
  };
  retryStorage: {
    params: undefined;
    result: StorageStatus;
  };
  releaseStorage: {
    params: undefined;
    result: { ok: true };
  };
  upsertDocument: {
    params: DocumentMetaInput;
    result: { ok: true };
  };
  deleteDocument: {
    params: { cts_hash: string };
    result: { ok: true };
  };
  restoreDocument: {
    params: { cts_hash: string };
    result: { ok: true };
  };
  purgeDocument: {
    params: { cts_hash: string };
    result: DocumentPurgeResult;
  };
  listDeletedDocuments: {
    params: undefined;
    result: string[];
  };
  upsertDocumentMeta: {
    params: DocumentMetaFieldsInput;
    result: { ok: true };
  };
  updateDocumentTitle: {
    params: { cts_hash: string; title: string };
    result: { ok: true };
  };
  updateReadingStats: {
    params: Omit<UpdateReadingStatsInput, 'now'>;
    result: { ok: true };
  };
  recordReadingActivity: {
    params: RecordReadingActivityInput;
    result: { ok: true };
  };
  getReadingStats: {
    params: undefined;
    result: ReadingStats;
  };
  touchOpened: {
    params: { cts_hash: string };
    result: { ok: true };
  };
  listDocumentsMissingMeta: {
    params: undefined;
    result: string[];
  };
  listDocuments: {
    params: undefined;
    result: StoredDocumentWithProgress[];
  };
  updateProgress: {
    params: UpdateProgressInput;
    result: { high_water_block: number; high_water_offset: number };
  };
  savePosition: {
    params: StoredReadingPosition;
    result: { ok: true };
  };
  getPosition: {
    params: { cts_hash: string };
    result: StoredReadingPosition | null;
  };
  saveAnnotation: {
    params: SaveAnnotationInput;
    result: { id: string };
  };
  deleteAnnotation: {
    params: { id: string };
    result: { ok: true };
  };
  restoreAnnotation: {
    params: { id: string };
    result: { ok: true };
  };
  purgeAnnotation: {
    params: { id: string };
    result: { ok: true };
  };
  getVisibleAnnotations: {
    params: GetVisibleAnnotationsInput;
    result: VisibleAnnotation[];
  };
  getBookNotebook: {
    params: GetBookNotebookInput;
    result: VisibleAnnotation[];
  };
  listAllNotes: {
    params: ListAllNotesInput;
    result: NotebookAnnotation[];
  };
  countHiddenAnnotations: {
    params: CountHiddenAnnotationsInput;
    result: number;
  };
  countVisibleAnnotationsByDoc: {
    params: CountVisibleByDocInput;
    result: Record<string, number>;
  };
  getUpcomingVoicePrefetch: {
    params: GetUpcomingVoicePrefetchInput;
    result: VoicePrefetchItem[];
  };
  markAudioCached: {
    params: MarkAudioCachedInput;
    result: { ok: true };
  };
  getChapterHotspots: {
    params: GetChapterHotspotsInput;
    result: ChapterHotspot[];
  };
  enqueueOutbox: {
    params: EnqueueOutboxInput;
    result: { id: string };
  };
  listDueOutbox: {
    params: { group_id: string; now?: number };
    result: OutboxEntry[];
  };
  ackOutbox: {
    params: { id: string; annotation_id: string };
    result: { ok: true };
  };
  failOutbox: {
    params: { id: string; next_retry_at: number };
    result: { ok: true };
  };
  hasPendingDelete: {
    params: { annotation_id: string };
    result: { pending: boolean };
  };
  getSyncCursor: {
    params: { group_id: string };
    result: number;
  };
  setSyncCursor: {
    params: { group_id: string; last_seq: number };
    result: { ok: true };
  };
  resetSyncCursors: {
    params: {};
    result: { ok: true };
  };
  indexDocumentBlocks: {
    params: { cts_hash: string; blocks: IndexBlockInput[] };
    result: { indexed: number };
  };
  isDocumentIndexed: {
    params: { cts_hash: string };
    result: boolean;
  };
  searchLibrary: {
    params: { query: string; cts_hash?: string; limit?: number; viewer_ids?: string[] };
    result: SearchHit[];
  };
  toggleReaction: {
    params: ToggleReactionInput;
    result: VisibleAnnotation | null;
  };
  getNewlyUnsealedPredictions: {
    params: {
      local_doc_hash: string;
      group_id: string;
      prev_high_water: number;
      next_high_water: number;
      current_user_id: string;
    };
    result: VisibleAnnotation[];
  };
  upsertTelemetry: {
    params: { cts_hash: string; entries: Array<{ block_index: number; dwell_ms: number; reread_count: number }> };
    result: { ok: true };
  };
  listTelemetry: {
    params: { cts_hash: string };
    result: TelemetryEntry[];
  };
  saveGroupKey: {
    params: { group_id: string; key_b64: string };
    result: { ok: true };
  };
  getGroupKey: {
    params: { group_id: string };
    result: string | null;
  };
  mergeReactionOps: {
    params: { ops: ReactionOp[] };
    result: { updated: number };
  };
  getDeviceIdentity: {
    params: undefined;
    result: StoredDeviceIdentity | null;
  };
  saveDeviceIdentity: {
    params: StoredDeviceIdentity;
    result: { ok: true };
  };
  createPassageLink: {
    params: Omit<PassageLink, 'id' | 'created_at'> & { id?: string; created_at?: number };
    result: PassageLink;
  };
  listPassageLinks: {
    params: { doc_hash?: string };
    result: PassageLink[];
  };
  deletePassageLink: {
    params: { id: string };
    result: { ok: true };
  };
  getVaultConfig: {
    params: undefined;
    result: VaultConfig | null;
  };
  saveVaultConfig: {
    params: { vault_id: string; key_b64: string; last_seq?: number };
    result: VaultConfig;
  };
  setVaultCursor: {
    params: { last_seq: number };
    result: { ok: true };
  };
  listBookmarks: {
    params: { cts_hash: string };
    result: Bookmark[];
  };
  listAllBookmarks: {
    params: undefined;
    result: Bookmark[];
  };
  toggleBookmark: {
    params: ToggleBookmarkInput;
    result: { bookmarked: boolean; bookmark: Bookmark | null };
  };
  deleteBookmark: {
    params: { id: string };
    result: { ok: true };
  };
  listShelves: {
    params: undefined;
    result: Shelf[];
  };
  createShelf: {
    params: { name: string };
    result: Shelf;
  };
  deleteShelf: {
    params: { id: string };
    result: { ok: true };
  };
  setBookShelves: {
    params: { cts_hash: string; shelf_ids: string[] };
    result: { ok: true };
  };
  listBookShelfMap: {
    params: undefined;
    result: Record<string, string[]>;
  };
  listReadingRecords: {
    params: ListReadingRecordsInput;
    result: StoredReadingRecord[];
  };
  getReadingRecord: {
    params: GetReadingRecordInput;
    result: StoredReadingRecord | null;
  };
  upsertReadingRecord: {
    params: ReadingRecordInput;
    result: StoredReadingRecord;
  };
  deleteReadingRecord: {
    params: { id: string };
    result: { ok: true; deleted: boolean };
  };
  restoreReadingRecord: {
    params: { id: string };
    result: StoredReadingRecord | null;
  };
  getReadingRecordByDocumentHash: {
    params: { linked_doc_hash: string };
    result: StoredReadingRecord | null;
  };
  linkReadingRecordToDocument: {
    params: { record_id: string; linked_doc_hash: string };
    result: StoredReadingRecord;
  };
  unlinkReadingRecordFromDocument: {
    params: { record_id: string };
    result: StoredReadingRecord;
  };
  listImportedHighlights: {
    params: { record_id: string };
    result: StoredImportedHighlight[];
  };
  getImportedHighlight: {
    params: { id: string };
    result: StoredImportedHighlight | null;
  };
  upsertImportedHighlight: {
    params: ImportedHighlightInput;
    result: StoredImportedHighlight;
  };
  listImportSources: {
    params: undefined;
    result: StoredImportSource[];
  };
  listImportBatches: {
    params: { source_id?: string };
    result: StoredImportBatch[];
  };
  getImportBatch: {
    params: { id: string };
    result: StoredImportBatch | null;
  };
  commitReadingImport: {
    params: CommitReadingImportInput;
    result: ReadingImportCommitResult;
  };
  undoReadingImport: {
    params: { batch_id: string };
    result: ReadingImportUndoResult;
  };
  /** One library sync operation; see librarySyncStorage.ts for each. */
  library: {
    params: { op: LibraryOperation; input: unknown };
    result: unknown;
  };
}

export interface IngestEpubResult {
  cts_hash: string;
  title: string;
  total_blocks: number;
  shingle_signature: number[];
  opfs_cts_path: string;
  author?: string;
  language?: string;
  cover_asset_id?: string;
}

export type DocumentFormat = 'epub' | 'pdf' | 'docx' | 'md' | 'txt';

export interface MediaRpcMap {
  /** Import any supported book file, dispatched on its filename extension. */
  ingestDocument: {
    params: { bytes: Uint8Array; filename: string };
    result: IngestEpubResult;
  };
  /** EPUB-only alias kept for callers and tests written before multi-format import. */
  ingestEpub: {
    params: { epubBytes: Uint8Array };
    result: IngestEpubResult;
  };
  readCanonicalDocument: {
    params: { opfs_cts_path: string };
    result: CanonicalDocument;
  };
  writeAudioBlob: {
    params: { annotation_id: string; buffer: ArrayBuffer };
    result: { audio_opfs_path: string };
  };
  readAudioBlob: {
    params: { audio_opfs_path: string };
    result: { buffer: ArrayBuffer };
  };
  deleteAudioBlob: {
    params: { audio_opfs_path: string };
    result: { ok: true };
  };
  deleteDocumentFiles: {
    params: { cts_hash: string; opfs_cts_path: string | null; audio_paths: string[] };
    /** Paths that could not be removed. NotFound counts as removed. */
    result: { ok: boolean; failed: string[] };
  };
  readAssetBlob: {
    params: { opfs_path: string; mime_type: string };
    result: { buffer: ArrayBuffer; mime_type: string };
  };
  /** Writes a reader-chosen cover image under the book's asset folder. */
  writeCoverImage: {
    params: { cts_hash: string; bytes: Uint8Array; mime_type: string };
    result: { asset_id: string; opfs_path: string; mime_type: string };
  };
  evictOldAudio: {
    params: { maxBytes?: number };
    result: { deletedFiles: string[]; remainingBytes: number };
  };
  packBook: {
    params: { cts_hash: string; opfs_cts_path: string };
    result: { bytes: Uint8Array; parts: string[] };
  };
  makeCover: {
    params: { cts_hash: string; opfs_cts_path: string; asset_id: string };
    result: CoverRecord | null;
  };
  saveCover: {
    params: { cts_hash: string; cover: CoverRecord };
    result: undefined;
  };
  downloadedParts: {
    params: { package_id: string; parts: string[] };
    result: number[];
  };
  savePart: {
    params: { package_id: string; index: number; sha256: string; bytes: Uint8Array };
    result: undefined;
  };
  unpackBook: {
    params: { package_id: string; cts_hash: string; bytes: number; parts: string[] };
    result: { opfs_cts_path: string; total_blocks: number; shingle_signature: number[] };
  };
  forgetParts: {
    params: { package_id?: string };
    result: undefined;
  };
}
