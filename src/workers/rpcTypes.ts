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
  readAssetBlob: {
    params: { opfs_path: string; mime_type: string };
    result: { buffer: ArrayBuffer; mime_type: string };
  };
  evictOldAudio: {
    params: { maxBytes?: number };
    result: { deletedFiles: string[]; remainingBytes: number };
  };
}
