import type { ReactionOp } from '../core/reactionCrdt';
import type { Annotation, CanonicalDocument } from '../core/types';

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
}

/** EPUB facts recorded per book. Progress is not part of this. */
export interface DocumentMetaFieldsInput {
  cts_hash: string;
  author?: string | null;
  language?: string | null;
  cover_asset_id?: string | null;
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
  resolution_status?: 'exact' | 'fuzzy' | 'orphaned';
}

export interface GetVisibleAnnotationsInput {
  local_doc_hash: string;
  group_id: string;
  current_user_id: string;
  start_block: number;
  end_block: number;
  debrief_mode?: boolean;
}

export interface VisibleAnnotation extends Annotation {
  sync_status: string;
  local_doc_hash: string;
  local_block_index: number;
  local_start_offset: number;
  local_end_offset: number;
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
}
