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
  updateReadingStats: {
    params: Omit<UpdateReadingStatsInput, 'now'>;
    result: { ok: true };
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

export interface MediaRpcMap {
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
  evictOldAudio: {
    params: { maxBytes?: number };
    result: { deletedFiles: string[]; remainingBytes: number };
  };
}
