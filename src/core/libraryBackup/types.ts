/**
 * Types and constants for the portable whole-library backup (`.marge-library.zip`).
 *
 * This is the *unencrypted local* backup format. Encrypted sync is a separate
 * feature and is not modeled here.
 *
 * Hard rule — secrets exclusion by allowlist: {@link LibrarySnapshot} is the
 * complete list of what may be serialized. Credentials, auth sessions/tokens,
 * Push subscriptions/endpoints, vault keys, device identity, Readwise API
 * tokens, P2P/connection secrets, sync cursors/outbox state and any other
 * unknown properties are never copied into a snapshot, an archive, or a
 * merged result. Normalization builds fresh objects field-by-field from this
 * allowlist, so unknown runtime properties on inputs are ignored.
 *
 * Field naming follows the existing storage layer: record fields are
 * snake_case (mirroring `src/workers/storageSchema.ts` tables and
 * `src/workers/rpcTypes.ts`), while snapshot containers use the camelCase
 * names below. Optional fields are omitted (never serialized as `null`) in
 * the canonical snapshot form.
 */

import type { HighlightColor } from '../types';
import type { LocalHighlightRecord, SourceKind } from '../readingImport/types';

/** Zip `manifest.json` format identifier. Archives without it are not library backups. */
export const LIBRARY_ARCHIVE_FORMAT = 'marge-library' as const;

/** Current (and only) supported archive/snapshot schema version. */
export const LIBRARY_ARCHIVE_VERSION = 1;

/** Merge-plan format identifier (returned by `planLibraryMerge`). */
export const LIBRARY_MERGE_PLAN_FORMAT = 'marge-library-merge-plan' as const;

export type LibraryDocumentFormat = 'epub' | 'pdf' | 'docx' | 'md' | 'txt';

export type SnapshotSourceKind = SourceKind | 'local';

/**
 * One row of the storage `documents` table plus the 1:1 `document_meta`
 * facts (author/language/cover), mirroring `StoredDocumentWithProgress`
 * minus reading-progress fields, which live in {@link SnapshotReadingRecord}.
 * `opfs_*_path` values are device-local metadata preserved verbatim so a
 * restore layer can recognize them; they are not instructions to read those
 * paths on another device.
 */
export interface SnapshotDocument {
  cts_hash: string;
  title: string;
  /** Path of the canonical CTS document in OPFS, when stored. */
  opfs_cts_path?: string;
  /** Path of the original source file in OPFS, when stored. */
  source_opfs_path?: string;
  format?: LibraryDocumentFormat;
  total_blocks: number;
  shingle_signature: number[];
  created_at: number;
  author?: string;
  language?: string;
  cover_asset_id?: string;
  sample_id?: string;
}

/**
 * Reading state for one document: `reading_progress` + `reading_position`
 * + the progress columns of `document_meta`, keyed by `cts_hash`.
 */
export interface SnapshotReadingRecord {
  cts_hash: string;
  high_water_block?: number;
  high_water_offset?: number;
  progress_updated_at?: number;
  chapter_index?: number;
  block_index?: number;
  chapter_ratio?: number;
  progress_pct?: number;
  finished_at?: number;
  last_opened_at?: number;
}

export interface SnapshotAnchor {
  source_cts_hash: string;
  block_index: number;
  start_offset: number;
  end_offset: number;
  relative_progress: number;
  exact: string;
  prefix: string;
  suffix: string;
}

/**
 * A personal/circle annotation in the shape of `src/core/types.ts` +
 * the storage `annotations` table, minus device/sync-local state.
 * Deliberately excluded: `audio_remote_url`, `signature`,
 * `continuation_signature`, `signer_public_jwk`, `hlc`, `sync_status`, `local_*` resolution fields
 * and CRDT `reaction_ops` (the materialized `reactions` map is kept).
 * `waveform_peaks` is a plain `number[]` here (the core type uses
 * `Uint8Array`; the normalizer accepts either and always emits numbers).
 * Voice audio bytes, when exported, live in `LibrarySnapshot.audio`
 * keyed by annotation id; `audio_opfs_path` is kept as metadata only.
 */
export interface SnapshotAnnotation {
  id: string;
  doc_hash: string;
  group_id: string;
  author_id: string;
  type: 'highlight' | 'comment' | 'voice' | 'scribble';
  highlight_color?: HighlightColor;
  anchor: SnapshotAnchor;
  /** Further blocks of a multi-block passage; omitted otherwise. */
  continuation?: SnapshotAnchor[];
  body_text?: string;
  audio_opfs_path?: string;
  waveform_peaks?: number[];
  created_at: number;
  parent_id?: string;
  updated_at?: number;
  reactions?: Record<string, string[]>;
  transcript_text?: string;
  unlock_at_block?: number;
  unlock_chapter_title?: string;
}

/** Storage `bookmarks` row (unique per `cts_hash` + `block_index`). */
export interface SnapshotBookmark {
  id: string;
  cts_hash: string;
  block_index: number;
  chapter_index: number;
  chapter_title?: string;
  snippet: string;
  created_at: number;
}

/** Storage `shelves` row. Names are unique within a snapshot. */
export interface SnapshotShelf {
  id: string;
  name: string;
  created_at: number;
}

/** Storage `passage_links` row. */
export interface SnapshotPassageLink {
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

/** Storage `reading_telemetry` row. */
export interface SnapshotTelemetryEntry {
  cts_hash: string;
  block_index: number;
  dwell_ms: number;
  reread_count: number;
  updated_at: number;
}

/** Storage `reading_daily_log` row. */
export interface SnapshotDailyLogEntry {
  day_key: string;
  seconds_read: number;
  blocks_read: number;
  updated_at: number;
}

/** Provenance of one companion import (Kindle/Readwise/local). */
export interface SnapshotImportSource {
  id: string;
  sourceKind: SnapshotSourceKind;
  externalKey?: string;
  cts_hash?: string;
  title?: string;
  author?: string;
  imported_at?: number;
  highlight_count?: number;
}

/**
 * One whole-library export: JSON-serializable records plus binary blobs.
 * This is the canonical form produced by `normalizeLibrarySnapshot`:
 * every array is sorted by its stable key, records are deduplicated by
 * primary key (latest updated/created stamp wins, ties broken by the
 * lexicographically smallest canonical record; archive decoding rejects
 * duplicates outright), optional `null`/`undefined` fields are omitted, and
 * `bookShelfMap` values are sorted and deduplicated.
 *
 * `documentBytes` holds the original EPUB/PDF/... bytes keyed by
 * `cts_hash`; `audio` holds voice-note bytes keyed by annotation id.
 */
export interface LibrarySnapshot {
  version: number;
  exported_at?: number;
  documents: SnapshotDocument[];
  annotations: SnapshotAnnotation[];
  bookmarks: SnapshotBookmark[];
  shelves: SnapshotShelf[];
  /** `cts_hash -> shelf_id[]`, mirroring `mapRowsToBookShelfMap` in storage. */
  bookShelfMap: Record<string, string[]>;
  passageLinks: SnapshotPassageLink[];
  readingRecords: SnapshotReadingRecord[];
  readingTelemetry: SnapshotTelemetryEntry[];
  readingDailyLog: SnapshotDailyLogEntry[];
  importedHighlights: LocalHighlightRecord[];
  importSources: SnapshotImportSource[];
  documentBytes: Record<string, Uint8Array>;
  audio: Record<string, Uint8Array>;
}

// ---------------------------------------------------------------------------
// Archive (zip) shape
// ---------------------------------------------------------------------------

export interface LibraryArchiveFileEntry {
  /** Lowercase hex SHA-256 of the uncompressed entry bytes. */
  sha256: string;
  /** Uncompressed byte length. */
  size: number;
}

export interface LibraryArchiveCounts {
  documents: number;
  annotations: number;
  bookmarks: number;
  shelves: number;
  bookShelfLinks: number;
  passageLinks: number;
  readingRecords: number;
  readingTelemetry: number;
  readingDailyLog: number;
  importedHighlights: number;
  importSources: number;
  documentBlobs: number;
  audioBlobs: number;
}

/**
 * `manifest.json` inside a `.marge-library.zip`. `files` lists every entry
 * except `manifest.json` itself, keyed by zip path in sorted order.
 * `content_hash` is the SHA-256 (hex) of the UTF-8 string formed by
 * concatenating, for each file path in sorted order,
 * `path + "\0" + sha256 + "\n"`. It covers the file list, so tampering
 * with any listed checksum or with the list itself is detectable.
 * Checksums guard integrity (accidental corruption); a local backup is
 * not authenticated — that is the encrypted-sync layer's job.
 */
export interface LibraryArchiveManifest {
  format: typeof LIBRARY_ARCHIVE_FORMAT;
  version: number;
  exported_at: number;
  counts: LibraryArchiveCounts;
  files: Record<string, LibraryArchiveFileEntry>;
  content_hash: string;
}

/** Shallow summary returned by `inspectLibraryArchive`. */
export interface LibraryArchiveInfo {
  format: string;
  version: number;
  exported_at: number;
  counts: LibraryArchiveCounts;
  content_hash: string;
  /** Total zip entries, including `manifest.json`. */
  entries: number;
  /** Compressed archive size in bytes. */
  archiveBytes: number;
}

// ---------------------------------------------------------------------------
// Errors and results
// ---------------------------------------------------------------------------

export type LibraryBackupErrorCode =
  | 'invalid_snapshot'
  | 'invalid_archive'
  | 'unsupported_format'
  | 'unsupported_version'
  | 'checksum_mismatch'
  | 'count_mismatch'
  | 'duplicate_record'
  | 'missing_entry'
  | 'unexpected_entry'
  | 'duplicate_entry'
  | 'path_traversal'
  | 'entry_too_large'
  | 'too_many_entries'
  | 'archive_too_large'
  | 'invalid_option'
  | 'invalid_merge_plan'
  | 'stale_merge_plan';

export class LibraryBackupError extends Error {
  readonly code: LibraryBackupErrorCode;
  /** JSON-path-like location of the problem, when applicable. */
  readonly path?: string;

  constructor(code: LibraryBackupErrorCode, message: string, path?: string) {
    super(message);
    this.name = 'LibraryBackupError';
    this.code = code;
    if (path !== undefined) this.path = path;
  }
}

export type ValidateSnapshotResult =
  | { ok: true; snapshot: LibrarySnapshot }
  | { ok: false; error: LibraryBackupError };

export type DecodeLibraryArchiveResult =
  | { ok: true; snapshot: LibrarySnapshot; manifest: LibraryArchiveManifest }
  | { ok: false; error: LibraryBackupError };

export type InspectLibraryArchiveResult =
  | { ok: true; info: LibraryArchiveInfo }
  | { ok: false; error: LibraryBackupError };

// ---------------------------------------------------------------------------
// Options and limits
// ---------------------------------------------------------------------------

/**
 * How duplicate primary keys inside one snapshot are resolved by
 * normalization. `'recency'` (default; merge/encode inputs): the record
 * with the latest updated/created stamp wins, ties broken by the
 * lexicographically smallest canonical record. `'reject'` (archive
 * decoding): any duplicate primary key is a typed `duplicate_record`
 * error — an archive produced by this library never contains duplicates,
 * so silently picking a winner could mask corruption or data regression.
 */
export interface NormalizeLibrarySnapshotOptions {
  duplicatePolicy?: 'recency' | 'reject';
}

export interface EncodeLibraryArchiveOptions {
  /** Export timestamp (ms since epoch). Defaults to the snapshot's
   *  `exported_at`, then to `Date.now()`. Also used as zip entry mtime. */
  exportedAt?: number;
  /** When false, voice-audio blobs are omitted (annotation metadata is
   *  kept). Defaults to true. */
  includeAudio?: boolean;
}

export interface LibraryArchiveLimits {
  maxArchiveBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
  maxTotalUncompressedBytes?: number;
}

/** Protective defaults enforced on declared (central-directory) sizes
 *  before any decompression happens. Callers may tighten them. */
export const DEFAULT_ARCHIVE_LIMITS = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxEntryBytes: 256 * 1024 * 1024,
  maxEntries: 100000,
  maxTotalUncompressedBytes: 1024 * 1024 * 1024,
} as const satisfies Required<LibraryArchiveLimits>;

// ---------------------------------------------------------------------------
// Merge plan / report
// ---------------------------------------------------------------------------

export type MergeSection =
  | 'documents'
  | 'documentBytes'
  | 'annotations'
  | 'audio'
  | 'shelves'
  | 'bookShelfMap'
  | 'bookmarks'
  | 'passageLinks'
  | 'readingRecords'
  | 'readingTelemetry'
  | 'readingDailyLog'
  | 'importedHighlights'
  | 'importSources';

export type MergeConflictKind =
  | 'value_mismatch'
  | 'blob_mismatch'
  | 'shelf_name_collision'
  | 'bookmark_block_collision'
  | 'dedupe_key_collision';

/**
 * One withheld/conflicting incoming item. Local data always wins; the
 * incoming value is never merged into the kept record. Reports are
 * sorted by `(section, key, kind)` so they are permutation-independent.
 */
export interface MergeConflict {
  section: MergeSection;
  key: string;
  kind: MergeConflictKind;
  /** Differing field names (sorted) for `value_mismatch`. */
  fields?: string[];
  /** Id/key of the kept local record, for cross-key collisions. */
  existingId?: string;
  /** Id/key of the withheld incoming record, for cross-key collisions. */
  incomingId?: string;
  existingSha256?: string;
  incomingSha256?: string;
  existingSize?: number;
  incomingSize?: number;
}

export interface MergeSectionCounts {
  added: number;
  unchanged: number;
  conflicts: number;
}

/**
 * Reviewable plan produced by `planLibraryMerge` and consumed by
 * `applyMergePlan`. `inputFingerprint` binds the plan to the exact
 * (normalized, blob-hash) inputs it was planned from; applying it to
 * different inputs is rejected as a stale plan. `exported_at` metadata
 * is excluded from the fingerprint.
 */
export interface MergePlan {
  format: typeof LIBRARY_MERGE_PLAN_FORMAT;
  version: number;
  inputFingerprint: string;
  counts: Record<MergeSection, MergeSectionCounts>;
  /** Sorted stable keys added per section (display keys for composite keys). */
  addedKeys: Record<MergeSection, string[]>;
  conflicts: MergeConflict[];
}

export interface MergeLibraryOptions {
  /** Only `'local-wins'` exists today; reserved for future policies. */
  conflictPolicy?: 'local-wins';
}

export interface MergeOutcome {
  snapshot: LibrarySnapshot;
  plan: MergePlan;
  /** Alias of `plan.conflicts`, for UI review lists. */
  conflicts: MergeConflict[];
  /** Alias of `plan` (the structured conflict/review report). */
  report: MergePlan;
}

/** Re-exported for callers mapping snapshot annotations. */
export type { HighlightColor };
export type { LocalHighlightRecord };