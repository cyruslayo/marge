import { computeStreakDays } from '../core/readingStats';
import type { HighlightColor } from '../core/types';
import { PERSONAL_GROUP_ID } from './rpcTypes';
import type {
  Bookmark,
  ChapterHotspot,
  DocumentMetaFieldsInput,
  DocumentMetaInput,
  EnqueueOutboxInput,
  GetChapterHotspotsInput,
  GetUpcomingVoicePrefetchInput,
  CountHiddenAnnotationsInput,
  CountVisibleByDocInput,
  GetBookNotebookInput,
  GetVisibleAnnotationsInput,
  ListAllNotesInput,
  NotebookAnnotation,
  MarkAudioCachedInput,
  OutboxEntry,
  PassageLink,
  ReadingStats,
  RecordReadingActivityInput,
  SaveAnnotationInput,
  SearchHit,
  Shelf,
  StoredDeviceIdentity,
  StoredDocumentWithProgress,
  StoredReadingPosition,
  TelemetryEntry,
  UpdateProgressInput,
  UpdateReadingStatsInput,
  VaultConfig,
  VisibleAnnotation,
  VoicePrefetchItem,
  ImportBatchSummary,
  ImportedHighlightAlignment,
  ReadingImportUndoSnapshot,
  ReadingRecordFields,
  SourceProgress,
  StoredImportBatch,
  StoredImportSource,
  StoredImportedHighlight,
  StoredReadingRecord,
} from './rpcTypes';
import {
  endMarker,
  isSameAnchorPosition,
  passageFields,
  sanitizeContinuation,
  sanitizeResolvedContinuation,
  verbatimResolution,
} from '../core/passage';

export type SqlBindValue = string | number | Uint8Array | null;

export interface SqlQuery {
  sql: string;
  params: SqlBindValue[];
}

export const SCHEMA_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS documents (
  cts_hash TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  opfs_cts_path TEXT NOT NULL,
  total_blocks INTEGER NOT NULL,
  shingle_signature TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reading_progress (
  cts_hash TEXT PRIMARY KEY,
  high_water_block INTEGER NOT NULL DEFAULT 0,
  high_water_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reading_position (
  cts_hash TEXT PRIMARY KEY,
  chapter_index INTEGER NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_ratio REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS annotations (
  id TEXT PRIMARY KEY,
  doc_hash TEXT NOT NULL,
  group_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  type TEXT CHECK(type IN ('highlight', 'comment', 'voice', 'scribble')),
  highlight_color TEXT DEFAULT 'amber',
  source_cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  relative_progress REAL NOT NULL,
  exact TEXT NOT NULL,
  prefix TEXT NOT NULL,
  suffix TEXT NOT NULL,
  body_text TEXT,
  audio_opfs_path TEXT,
  audio_remote_url TEXT,
  waveform_peaks BLOB,
  sync_status TEXT NOT NULL DEFAULT 'local',
  created_at INTEGER NOT NULL,
  parent_id TEXT,
  updated_at INTEGER,
  hlc TEXT,
  reactions_json TEXT,
  transcript_text TEXT,
  unlock_at_block INTEGER,
  unlock_chapter_title TEXT,
  signature TEXT,
  signer_public_jwk TEXT,
  continuation_json TEXT,
  continuation_signature TEXT
);

CREATE INDEX IF NOT EXISTS idx_annotations_anchor
  ON annotations(doc_hash, group_id, block_index, end_offset);

-- A reader's placed ribbon. One row per block, removed by a second tap.
CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_index INTEGER NOT NULL,
  chapter_title TEXT,
  snippet TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_doc
  ON bookmarks(cts_hash, block_index);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmarks_doc_block
  ON bookmarks(cts_hash, block_index);

-- Reader-made collections. A shelf can hold any number of books, and a book any number
-- of shelves. Names are unique so the chip strip never shows a duplicate.
CREATE TABLE IF NOT EXISTS shelves (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS book_shelves (
  shelf_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (shelf_id, cts_hash)
);

CREATE INDEX IF NOT EXISTS idx_book_shelves_cts
  ON book_shelves(cts_hash);

CREATE TABLE IF NOT EXISTS local_resolved_anchors (
  annotation_id TEXT PRIMARY KEY,
  local_doc_hash TEXT NOT NULL,
  local_block_index INTEGER NOT NULL,
  local_start_offset INTEGER NOT NULL,
  local_end_offset INTEGER NOT NULL,
  resolution_status TEXT CHECK(resolution_status IN ('exact', 'fuzzy', 'orphaned')),
  local_continuation_json TEXT,
  local_last_block INTEGER,
  local_last_offset INTEGER
);

CREATE INDEX IF NOT EXISTS idx_resolved_anchors_lookup
  ON local_resolved_anchors(local_doc_hash, local_block_index, local_end_offset);

-- A deletion hides the record so it can be undone. The row stays after the record is
-- purged, so a later group import cannot bring the annotation back.
CREATE TABLE IF NOT EXISTS deleted_annotations (
  annotation_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

-- A removed book stays hidden until its Undo window passes; then its rows are purged.
CREATE TABLE IF NOT EXISTS deleted_documents (
  cts_hash TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

-- A separate table, because existing databases never gain new columns on documents.
CREATE TABLE IF NOT EXISTS sample_books (
  sample_id TEXT PRIMARY KEY,
  cts_hash TEXT NOT NULL
);

-- EPUB facts and reading stats for the library shelf. Also a side table.
CREATE TABLE IF NOT EXISTS document_meta (
  cts_hash TEXT PRIMARY KEY,
  author TEXT,
  language TEXT,
  cover_asset_id TEXT,
  progress_pct REAL,
  finished_at INTEGER,
  last_opened_at INTEGER,
  -- When the reader last edited the title, author or cover themselves.
  details_edited_at INTEGER
);

-- Manuscripts received from a circle host. They belong to the host, so they never sync.
CREATE TABLE IF NOT EXISTS circle_books (
  cts_hash TEXT PRIMARY KEY
);

-- Library sync, per account used on this device (see librarySyncStorage.ts).
CREATE TABLE IF NOT EXISTS library_accounts (
  user_id TEXT PRIMARY KEY,
  library_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  asked INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER NOT NULL DEFAULT 0,
  last_full_at INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER
);

-- The last version of each record shared with the server.
CREATE TABLE IF NOT EXISTS library_records (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, id)
);

CREATE TABLE IF NOT EXISTS library_books (
  user_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  skip TEXT,
  had_local INTEGER NOT NULL DEFAULT 0,
  gone INTEGER NOT NULL DEFAULT 0,
  package_id TEXT,
  package_bytes INTEGER NOT NULL DEFAULT 0,
  problem TEXT,
  PRIMARY KEY (user_id, cts_hash)
);

-- The newest place of each book known to every device, passed on without the server.
CREATE TABLE IF NOT EXISTS library_places (
  user_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (user_id, cts_hash)
);

-- Details that lost a merge, kept so that nothing the reader typed is gone for good.
CREATE TABLE IF NOT EXISTS library_kept (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  data TEXT NOT NULL,
  kept_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  annotation_id TEXT NOT NULL,
  op_type TEXT CHECK(op_type IN ('upsert', 'delete')) NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  enqueue_seq INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_due
  ON sync_outbox(group_id, next_retry_at, created_at);

CREATE TABLE IF NOT EXISTS sync_cursors (
  group_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
  cts_hash UNINDEXED,
  block_index UNINDEXED,
  chapter_index UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  annotation_id UNINDEXED,
  local_doc_hash UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS reading_telemetry (
  cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  dwell_ms INTEGER NOT NULL DEFAULT 0,
  reread_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (cts_hash, block_index)
);

-- One row per local reading day, for the streak and total-time strip on the shelf.
CREATE TABLE IF NOT EXISTS reading_daily_log (
  day_key TEXT PRIMARY KEY,
  seconds_read INTEGER NOT NULL DEFAULT 0,
  blocks_read INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_keys (
  group_id TEXT PRIMARY KEY,
  key_b64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS annotation_reactions (
  annotation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  active INTEGER NOT NULL,
  hlc TEXT NOT NULL,
  PRIMARY KEY (annotation_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS device_identity (
  id TEXT PRIMARY KEY,
  public_jwk TEXT NOT NULL,
  private_jwk TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS passage_links (
  id TEXT PRIMARY KEY,
  from_doc_hash TEXT NOT NULL,
  from_block_index INTEGER NOT NULL,
  from_exact TEXT NOT NULL,
  to_doc_hash TEXT NOT NULL,
  to_block_index INTEGER NOT NULL,
  to_exact TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passage_links_from ON passage_links(from_doc_hash, from_block_index);
CREATE INDEX IF NOT EXISTS idx_passage_links_to ON passage_links(to_doc_hash, to_block_index);

CREATE TABLE IF NOT EXISTS vault_config (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  key_b64 TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Companion reading (v8): user-book relationships, import provenance, and
-- canonical imported highlights. Additive only; existing databases gain the
-- tables empty. No foreign keys, matching the rest of this schema — integrity
-- is enforced by the reading-import engine in readingImportStorage.ts.
CREATE TABLE IF NOT EXISTS reading_records (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT,
  identifiers_json TEXT,
  linked_doc_hash TEXT,
  cover_asset_id TEXT,
  cover_style_json TEXT,
  status TEXT NOT NULL DEFAULT 'reading',
  source_progress_json TEXT,
  import_source_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  hlc TEXT,
  deleted_at INTEGER
);

-- One document is linked by at most one active record. Soft-deleted records
-- and unlinked records do not participate.
CREATE UNIQUE INDEX IF NOT EXISTS idx_reading_records_linked_doc
  ON reading_records(linked_doc_hash)
  WHERE linked_doc_hash IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_reading_records_deleted
  ON reading_records(deleted_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_reading_records_source
  ON reading_records(import_source_id);

CREATE TABLE IF NOT EXISTS import_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT,
  metadata_json TEXT,
  cursor_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  hlc TEXT
);

CREATE TABLE IF NOT EXISTS import_batches (
  id TEXT PRIMARY KEY,
  source_id TEXT,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  summary_json TEXT,
  undo_snapshot_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_import_batches_source
  ON import_batches(source_id, created_at DESC);

CREATE TABLE IF NOT EXISTS imported_highlights (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  import_source_id TEXT,
  batch_id TEXT,
  external_key TEXT,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'highlight',
  quote TEXT,
  note TEXT,
  location TEXT,
  location_start REAL,
  location_end REAL,
  page TEXT,
  chapter TEXT,
  color TEXT,
  source_created_at TEXT,
  source_updated_at TEXT,
  provenance_json TEXT,
  alignment_json TEXT,
  materialized_annotation_ids_json TEXT NOT NULL DEFAULT '[]',
  pinned_placement INTEGER NOT NULL DEFAULT 0,
  user_edited_fields_json TEXT NOT NULL DEFAULT '[]',
  source_removed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  hlc TEXT
);

CREATE INDEX IF NOT EXISTS idx_imported_highlights_record
  ON imported_highlights(record_id, chapter, location_start, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_imported_highlights_dedupe
  ON imported_highlights(record_id, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_imported_highlights_batch
  ON imported_highlights(batch_id);
CREATE INDEX IF NOT EXISTS idx_imported_highlights_external
  ON imported_highlights(import_source_id, external_key)
  WHERE external_key IS NOT NULL;
`;

// v8: companion reading records, import sources/batches, and imported
// highlights (additive tables in SCHEMA_MIGRATION_SQL; see section at end
// of this file for their builders). Existing rows/tables are untouched.
// v9: passages spanning several blocks (continuation columns).
export const CURRENT_SCHEMA_VERSION = 10;

export interface MigrationDbLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  exec(sqlOrOpts: any): any;
}

const V2_ANNOTATION_COLUMNS: Array<{ name: string; def: string }> = [
  { name: 'parent_id', def: 'TEXT' },
  { name: 'updated_at', def: 'INTEGER' },
  { name: 'hlc', def: 'TEXT' },
  { name: 'reactions_json', def: 'TEXT' },
  { name: 'transcript_text', def: 'TEXT' },
  { name: 'unlock_at_block', def: 'INTEGER' },
  { name: 'unlock_chapter_title', def: 'TEXT' },
];

const V3_ANNOTATION_COLUMNS: Array<{ name: string; def: string }> = [
  { name: 'signature', def: 'TEXT' },
  { name: 'signer_public_jwk', def: 'TEXT' },
];

const V4_ANNOTATION_COLUMNS: Array<{ name: string; def: string }> = [
  { name: 'highlight_color', def: "TEXT DEFAULT 'amber'" },
];

const V9_ANNOTATION_COLUMNS: Array<{ name: string; def: string }> = [
  { name: 'continuation_json', def: 'TEXT' },
  { name: 'continuation_signature', def: 'TEXT' },
];

const ANNOTATION_COLUMNS_TO_ADD = [
  ...V2_ANNOTATION_COLUMNS,
  ...V3_ANNOTATION_COLUMNS,
  ...V4_ANNOTATION_COLUMNS,
  ...V9_ANNOTATION_COLUMNS,
];

const V9_RESOLVED_ANCHOR_COLUMNS: Array<{ name: string; def: string }> = [
  { name: 'local_continuation_json', def: 'TEXT' },
  { name: 'local_last_block', def: 'INTEGER' },
  { name: 'local_last_offset', def: 'INTEGER' },
];

export function runSchemaMigrations(db: MigrationDbLike): void {
  db.exec(SCHEMA_MIGRATION_SQL);

  const versionRows = db.exec({
    sql: 'PRAGMA user_version',
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as Array<{ user_version?: number }>;
  const currentVersion = Number(versionRows[0]?.user_version ?? 0);

  // Columns are checked even at the current version: a table created by an
  // older build can still be missing one that the SQL above only declares for
  // new databases.
  const cols = db.exec({
    sql: 'PRAGMA table_info(annotations)',
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as Array<{ name?: string }>;
  const existing = new Set(cols.map((c) => String(c.name ?? '')));
  for (const col of ANNOTATION_COLUMNS_TO_ADD) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE annotations ADD COLUMN ${col.name} ${col.def}`);
    }
  }
  const resolvedCols = db.exec({
    sql: 'PRAGMA table_info(local_resolved_anchors)',
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as Array<{ name?: string }>;
  const resolvedExisting = new Set(resolvedCols.map((c) => String(c.name ?? '')));
  for (const col of V9_RESOLVED_ANCHOR_COLUMNS) {
    if (!resolvedExisting.has(col.name)) {
      db.exec(`ALTER TABLE local_resolved_anchors ADD COLUMN ${col.name} ${col.def}`);
    }
  }
  // v10: when the reader edited a book's details, so sync can tell an edit from an import.
  const metaCols = db.exec({
    sql: 'PRAGMA table_info(document_meta)',
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as Array<{ name?: string }>;
  if (!metaCols.some((c) => c.name === 'details_edited_at')) {
    db.exec('ALTER TABLE document_meta ADD COLUMN details_edited_at INTEGER');
  }
  // v7: monotonic outbox ordering. Ordering by created_at alone let same-ms
  // entries reorder intents (`del:<id>` sorted before `upsert:<id>`), and a
  // re-enqueued op kept its original position. enqueue_seq is assigned at every
  // enqueue (see buildEnqueueOutboxSql) so the latest intent sorts last;
  // created_at is retained for display only.
  const outboxCols = db.exec({
    sql: 'PRAGMA table_info(sync_outbox)',
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as Array<{ name?: string }>;
  const outboxExisting = new Set(outboxCols.map((c) => String(c.name ?? '')));
  if (!outboxExisting.has('enqueue_seq')) {
    db.exec('ALTER TABLE sync_outbox ADD COLUMN enqueue_seq INTEGER NOT NULL DEFAULT 0');
    // Backfill pre-existing rows in the old drain order (created_at, id) as the
    // best available approximation of the order they were enqueued in.
    db.exec(`
      UPDATE sync_outbox SET enqueue_seq = (
        SELECT COUNT(*) FROM sync_outbox AS prev
        WHERE prev.created_at < sync_outbox.created_at
           OR (prev.created_at = sync_outbox.created_at AND prev.id <= sync_outbox.id)
      )
    `);
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_sync_outbox_enqueue_seq ON sync_outbox(group_id, enqueue_seq)'
  );
  // An older build dropped the continuation of circle notes it received: pull them once more.
  if (currentVersion >= 1 && currentVersion < 9) {
    const q = buildResetSyncCursorsSql();
    db.exec({ sql: q.sql, bind: q.params });
  }
  if (currentVersion < CURRENT_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
  }
}

/** Progress at or above this counts as finished. */
export const FINISHED_PROGRESS_PCT = 99.5;

function clampPct(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
}

function nullableString(value: unknown): string | null {
  return value == null ? null : String(value);
}

export function buildUpsertDocumentSql(doc: DocumentMetaInput, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO documents (cts_hash, title, opfs_cts_path, total_blocks, shingle_signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        -- Importing the same file again must not undo a title the reader typed.
        title = CASE WHEN EXISTS (
          SELECT 1 FROM document_meta m
          WHERE m.cts_hash = documents.cts_hash AND m.details_edited_at IS NOT NULL
        ) THEN documents.title ELSE excluded.title END,
        opfs_cts_path = excluded.opfs_cts_path,
        total_blocks = excluded.total_blocks,
        shingle_signature = excluded.shingle_signature
    `,
    params: [
      doc.cts_hash,
      doc.title,
      doc.opfs_cts_path,
      doc.total_blocks,
      JSON.stringify(doc.shingle_signature),
      doc.created_at ?? now,
    ],
  };
}

/** Removing a book hides it at once; Undo or the purge settles it. */
export function buildDeleteDocumentSql(ctsHash: string, now = Date.now()): SqlQuery {
  return {
    sql: 'INSERT OR REPLACE INTO deleted_documents (cts_hash, deleted_at) VALUES (?, ?)',
    params: [ctsHash, now],
  };
}

export function buildRestoreDocumentSql(ctsHash: string): SqlQuery {
  return { sql: 'DELETE FROM deleted_documents WHERE cts_hash = ?', params: [ctsHash] };
}

/**
 * A fresh import of the same book wins over a removal still waiting to be purged. Run before
 * the purge, so the purge then finds no tombstone and leaves the new book alone.
 */
export function buildClearDocumentTombstoneSql(ctsHash: string): SqlQuery {
  return { sql: 'DELETE FROM deleted_documents WHERE cts_hash = ?', params: [ctsHash] };
}

export const SQL_LIST_DELETED_DOCUMENTS = `
  SELECT cts_hash FROM deleted_documents ORDER BY deleted_at ASC, cts_hash ASC
`;

export function buildDocumentCtsPathSql(ctsHash: string): SqlQuery {
  return {
    sql: 'SELECT opfs_cts_path FROM documents WHERE cts_hash = ?',
    params: [ctsHash],
  };
}

/** Audio files of this book's voice memos, collected before their rows are erased. */
export function buildListDocumentAudioPathsSql(ctsHash: string): SqlQuery {
  return {
    sql: `
      SELECT audio_opfs_path
      FROM annotations
      WHERE doc_hash = ? AND audio_opfs_path IS NOT NULL
      ORDER BY id
    `,
    params: [ctsHash],
  };
}

/**
 * Erases every row a book owns. Each statement is guarded by its tombstone, and the tombstone
 * goes last. Rows that find annotations by subquery go before the annotations themselves.
 */
export function buildPurgeDocumentSqls(ctsHash: string): SqlQuery[] {
  const stillDeleted = 'EXISTS (SELECT 1 FROM deleted_documents WHERE cts_hash = ?)';
  const ownAnnotations = 'SELECT id FROM annotations WHERE doc_hash = ?';
  // deleted_annotations rows are deliberately kept: they stop a group pull from
  // resurrecting notes the reader deleted if the same book is imported again.
  return [
    {
      // Anchors of other books' annotations can also point into this book.
      sql: `DELETE FROM local_resolved_anchors
            WHERE (annotation_id IN (${ownAnnotations}) OR local_doc_hash = ?) AND ${stillDeleted}`,
      params: [ctsHash, ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM annotations WHERE doc_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM reading_progress WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM reading_position WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM sample_books WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM document_meta WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM bookmarks WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      // Shelf membership belongs to the book, so it leaves with the book.
      sql: `DELETE FROM book_shelves WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    {
      sql: `DELETE FROM documents WHERE cts_hash = ? AND ${stillDeleted}`,
      params: [ctsHash, ctsHash],
    },
    { sql: 'DELETE FROM deleted_documents WHERE cts_hash = ?', params: [ctsHash] },
  ];
}

export function buildMarkSampleSql(sampleId: string, ctsHash: string): SqlQuery {
  return {
    sql: `
      INSERT INTO sample_books (sample_id, cts_hash) VALUES (?, ?)
      ON CONFLICT(sample_id) DO UPDATE SET cts_hash = excluded.cts_hash
    `,
    params: [sampleId, ctsHash],
  };
}

export function buildInitProgressSql(ctsHash: string, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT OR IGNORE INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at)
      VALUES (?, 0, 0, ?)
    `,
    params: [ctsHash, now],
  };
}

export const SQL_LIST_DOCUMENTS = `
  SELECT
    d.cts_hash,
    d.title,
    d.opfs_cts_path,
    d.total_blocks,
    d.shingle_signature,
    d.created_at,
    COALESCE(rp.high_water_block, 0) AS high_water_block,
    COALESCE(rp.high_water_offset, 0) AS high_water_offset,
    COALESCE(rp.updated_at, d.created_at) AS progress_updated_at,
    sb.sample_id,
    dm.author,
    dm.language,
    dm.cover_asset_id,
    dm.progress_pct,
    dm.finished_at,
    dm.last_opened_at
  FROM documents d
  LEFT JOIN reading_progress rp ON rp.cts_hash = d.cts_hash
  LEFT JOIN sample_books sb ON sb.cts_hash = d.cts_hash
  LEFT JOIN document_meta dm ON dm.cts_hash = d.cts_hash
  WHERE NOT EXISTS (SELECT 1 FROM deleted_documents x WHERE x.cts_hash = d.cts_hash)
  ORDER BY d.created_at DESC
`;

/**
 * Books with no EPUB facts recorded. A row whose three facts are all empty also counts: a
 * book opened before the backfill ran gets a stats row from the reader first.
 */
export const SQL_LIST_DOCUMENTS_MISSING_META = `
  SELECT d.cts_hash
  FROM documents d
  LEFT JOIN document_meta dm ON dm.cts_hash = d.cts_hash
  WHERE (dm.cts_hash IS NULL
    OR (dm.author IS NULL AND dm.language IS NULL AND dm.cover_asset_id IS NULL))
    AND NOT EXISTS (SELECT 1 FROM deleted_documents x WHERE x.cts_hash = d.cts_hash)
  ORDER BY d.created_at DESC
`;

/** The reader changed this book's details. */
export function buildStampDetailsEditedSql(ctsHash: string, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO document_meta (cts_hash, details_edited_at) VALUES (?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET details_edited_at = excluded.details_edited_at
    `,
    params: [ctsHash, now],
  };
}

export function buildMarkCircleBookSql(ctsHash: string): SqlQuery {
  return { sql: 'INSERT OR IGNORE INTO circle_books (cts_hash) VALUES (?)', params: [ctsHash] };
}

/** The reader added their own copy of the file. */
export function buildUnmarkCircleBookSql(ctsHash: string): SqlQuery {
  return { sql: 'DELETE FROM circle_books WHERE cts_hash = ?', params: [ctsHash] };
}

/**
 * Writes only the EPUB facts. The progress columns are left alone, and so are an author and
 * cover the reader edited, unless this is such an edit.
 */
export function buildUpsertDocumentMetaSql(input: DocumentMetaFieldsInput): SqlQuery {
  const keepEdited = (column: string) =>
    input.edited
      ? `excluded.${column}`
      : `CASE WHEN document_meta.details_edited_at IS NULL
           THEN excluded.${column} ELSE document_meta.${column} END`;
  return {
    sql: `
      INSERT INTO document_meta (cts_hash, author, language, cover_asset_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        author = ${keepEdited('author')},
        language = excluded.language,
        cover_asset_id = ${keepEdited('cover_asset_id')}
    `,
    params: [
      input.cts_hash,
      input.author ?? null,
      input.language ?? null,
      input.cover_asset_id ?? null,
    ],
  };
}

/**
 * Records the reader's current percent. finished_at is set the first time the book reaches
 * the finish mark and is never cleared, even if progress later drops.
 */
export function buildUpdateReadingStatsSql(input: UpdateReadingStatsInput): SqlQuery {
  const now = input.now ?? Date.now();
  const pct = clampPct(input.progress_pct);
  return {
    sql: `
      INSERT INTO document_meta (cts_hash, progress_pct, finished_at, last_opened_at)
      VALUES (?, ?, CASE WHEN ? >= ${FINISHED_PROGRESS_PCT} THEN ? END, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        progress_pct = excluded.progress_pct,
        finished_at = COALESCE(
          document_meta.finished_at,
          CASE WHEN excluded.progress_pct >= ${FINISHED_PROGRESS_PCT} THEN ? END
        ),
        last_opened_at = excluded.last_opened_at
    `,
    params: [input.cts_hash, pct, pct, now, now, now],
  };
}

export function buildTouchOpenedSql(ctsHash: string, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO document_meta (cts_hash, last_opened_at) VALUES (?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET last_opened_at = excluded.last_opened_at
    `,
    params: [ctsHash, now],
  };
}

export function buildUpdateProgressSql(input: UpdateProgressInput, now = Date.now()): SqlQuery {
  if (input.force) {
    return {
      sql: `
        INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(cts_hash) DO UPDATE SET
          high_water_block = excluded.high_water_block,
          high_water_offset = excluded.high_water_offset,
          updated_at = excluded.updated_at
      `,
      params: [input.cts_hash, input.high_water_block, input.high_water_offset, now],
    };
  }

  return {
    sql: `
      INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        high_water_offset = CASE
          WHEN excluded.high_water_block > reading_progress.high_water_block THEN excluded.high_water_offset
          WHEN excluded.high_water_block = reading_progress.high_water_block
               AND excluded.high_water_offset > reading_progress.high_water_offset THEN excluded.high_water_offset
          ELSE reading_progress.high_water_offset
        END,
        high_water_block = MAX(reading_progress.high_water_block, excluded.high_water_block),
        updated_at = CASE
          WHEN excluded.high_water_block > reading_progress.high_water_block
               OR (excluded.high_water_block = reading_progress.high_water_block
                   AND excluded.high_water_offset > reading_progress.high_water_offset)
          THEN excluded.updated_at
          ELSE reading_progress.updated_at
        END
    `,
    params: [input.cts_hash, input.high_water_block, input.high_water_offset, now],
  };
}

/** The current spot moves both ways, unlike the high-water mark. */
export function buildSavePositionSql(input: StoredReadingPosition, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO reading_position (cts_hash, chapter_index, block_index, chapter_ratio, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        chapter_index = excluded.chapter_index,
        block_index = excluded.block_index,
        chapter_ratio = excluded.chapter_ratio,
        updated_at = excluded.updated_at
    `,
    params: [input.cts_hash, input.chapter_index, input.block_index, input.chapter_ratio, now],
  };
}

export function buildGetPositionSql(ctsHash: string): SqlQuery {
  return {
    sql: `
      SELECT cts_hash, chapter_index, block_index, chapter_ratio
      FROM reading_position WHERE cts_hash = ?
    `,
    params: [ctsHash],
  };
}

export function mapRowToReadingPosition(row: Record<string, unknown>): StoredReadingPosition {
  return {
    cts_hash: String(row.cts_hash),
    chapter_index: Number(row.chapter_index),
    block_index: Number(row.block_index),
    chapter_ratio: Number(row.chapter_ratio ?? 0),
  };
}

export function buildSaveAnnotationSql(input: SaveAnnotationInput): SqlQuery {
  const continuation = sanitizeContinuation(input.continuation);
  return {
    sql: `
      INSERT OR REPLACE INTO annotations (
        id, doc_hash, group_id, author_id, type, highlight_color,
        source_cts_hash, block_index, start_offset, end_offset, relative_progress,
        exact, prefix, suffix,
        body_text, audio_opfs_path, audio_remote_url, waveform_peaks,
        sync_status, created_at,
        parent_id, updated_at, hlc, reactions_json, transcript_text,
        unlock_at_block, unlock_chapter_title, signature, signer_public_jwk,
        continuation_json, continuation_signature
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    params: [
      input.id,
      input.doc_hash,
      input.group_id,
      input.author_id,
      input.type,
      input.highlight_color ?? 'amber',
      input.anchor.source_cts_hash,
      input.anchor.block_index,
      input.anchor.start_offset,
      input.anchor.end_offset,
      input.anchor.relative_progress,
      input.anchor.exact,
      input.anchor.prefix,
      input.anchor.suffix,
      input.body_text ?? null,
      input.audio_opfs_path ?? null,
      input.audio_remote_url ?? null,
      input.waveform_peaks ?? null,
      input.sync_status ?? 'local',
      input.created_at,
      input.parent_id ?? null,
      input.updated_at ?? null,
      input.hlc ?? null,
      input.reactions ? JSON.stringify(input.reactions) : null,
      input.transcript_text ?? null,
      input.unlock_at_block ?? null,
      input.unlock_chapter_title ?? null,
      input.signature ?? null,
      input.signer_public_jwk ? JSON.stringify(input.signer_public_jwk) : null,
      continuation ? JSON.stringify(continuation) : null,
      continuation ? (input.continuation_signature ?? null) : null,
    ],
  };
}

/** The row a save is about to replace, with or without a resolved position. */
export function buildStoredAnnotationSql(id: string): SqlQuery {
  return {
    sql: `
      SELECT a.*, lra.local_doc_hash, lra.local_block_index, lra.local_start_offset,
        lra.local_end_offset, lra.resolution_status, lra.local_continuation_json
      FROM annotations a
      LEFT JOIN local_resolved_anchors lra ON lra.annotation_id = a.id
      WHERE a.id = ?
    `,
    params: [id],
  };
}

/**
 * What a save may not take away from the stored row (from buildStoredAnnotationSql).
 *
 * - Anchors never change after creation, so a save without the continuation (an older app
 *   re-pushing the whole note on a reaction) keeps the stored one.
 * - A copy from the group that is older than this device's (a replay from the start, before a
 *   pending or local-only edit reached the server) changes nothing but a missing continuation.
 * - The group never knows where this device cached the audio.
 */
export function mergeWithStored(
  input: SaveAnnotationInput,
  row: Record<string, unknown> | undefined
): SaveAnnotationInput {
  if (!row) return input;
  const stored = mapRowToVisibleAnnotation(row);
  const placed = row.local_doc_hash != null;
  const inbound = input.sync_status === 'synced';
  const stale = inbound && Boolean(stored.hlc && input.hlc && stored.hlc > input.hlc);

  let merged: SaveAnnotationInput;
  if (stale) {
    merged = { ...stored, sync_status: stored.sync_status as SaveAnnotationInput['sync_status'] };
    // It may still place the note in a book this device has not placed it in.
    if (!placed || stored.local_doc_hash !== input.local_doc_hash) {
      Object.assign(merged, {
        local_continuation: input.local_continuation,
        local_doc_hash: input.local_doc_hash,
        local_block_index: input.local_block_index,
        local_start_offset: input.local_start_offset,
        local_end_offset: input.local_end_offset,
        resolution_status: input.resolution_status,
      });
    }
  } else {
    merged = { ...input };
    if (inbound && !input.audio_opfs_path && stored.audio_opfs_path) {
      merged.audio_opfs_path = stored.audio_opfs_path;
    }
  }

  if (!isSameAnchorPosition(stored.anchor, input.anchor)) return merged;

  if (!sanitizeContinuation(merged.continuation)) {
    const source = stored.continuation ? stored : input;
    merged.continuation = source.continuation;
    merged.continuation_signature = source.continuation_signature;
  }
  const localHash = merged.local_doc_hash ?? merged.doc_hash;
  if (!merged.local_continuation && merged.continuation) {
    if (placed && stored.local_continuation && stored.local_doc_hash === localHash) {
      merged.local_continuation = stored.local_continuation;
      if (stored.resolution_status === 'fuzzy') merged.resolution_status = 'fuzzy';
    } else if (stale && input.local_doc_hash === localHash) {
      merged.local_continuation = input.local_continuation;
    }
    if (!merged.local_continuation && merged.local_block_index !== undefined) {
      // Not placed in this book yet: at least keep the shield on until about its last block.
      const last = merged.continuation[merged.continuation.length - 1];
      const span = last.block_index - merged.anchor.block_index;
      merged.local_continuation = [endMarker(merged.local_block_index + span, 0)];
    }
  }
  return merged;
}

export function buildUpsertResolvedAnchorSql(input: SaveAnnotationInput): SqlQuery {
  const localDocHash = input.local_doc_hash ?? input.doc_hash;
  const localBlockIndex = input.local_block_index ?? input.anchor.block_index;
  const localStartOffset = input.local_start_offset ?? input.anchor.start_offset;
  const localEndOffset = input.local_end_offset ?? input.anchor.end_offset;
  const status = input.resolution_status ?? 'exact';
  // Positions from the anchors only make sense when no local ones were worked out.
  const unresolved =
    input.local_block_index === undefined &&
    input.local_start_offset === undefined &&
    input.local_end_offset === undefined;
  const candidate =
    sanitizeResolvedContinuation(input.local_continuation) ??
    (unresolved ? verbatimResolution(input.anchor, input.continuation).continuation : undefined);
  // A passage cannot continue before it starts, whatever a peer sent.
  const pieces = candidate && candidate[0].block_index > localBlockIndex ? candidate : undefined;
  const last = pieces?.[pieces.length - 1];

  return {
    sql: `
      INSERT INTO local_resolved_anchors (
        annotation_id, local_doc_hash, local_block_index, local_start_offset, local_end_offset, resolution_status,
        local_continuation_json, local_last_block, local_last_offset
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(annotation_id) DO UPDATE SET
        local_doc_hash = excluded.local_doc_hash,
        local_block_index = excluded.local_block_index,
        local_start_offset = excluded.local_start_offset,
        local_end_offset = excluded.local_end_offset,
        resolution_status = excluded.resolution_status,
        local_continuation_json = excluded.local_continuation_json,
        local_last_block = excluded.local_last_block,
        local_last_offset = excluded.local_last_offset
    `,
    params: [
      input.id,
      localDocHash,
      localBlockIndex,
      localStartOffset,
      localEndOffset,
      status,
      pieces ? JSON.stringify(pieces) : null,
      last?.block_index ?? null,
      last?.end_offset ?? null,
    ],
  };
}

export function buildDeleteAnnotationSql(id: string, now = Date.now()): SqlQuery {
  return {
    sql: 'INSERT OR REPLACE INTO deleted_annotations (annotation_id, deleted_at) VALUES (?, ?)',
    params: [id, now],
  };
}

export function buildRestoreAnnotationSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM deleted_annotations WHERE annotation_id = ?', params: [id] };
}

export const SQL_LIST_HIDDEN_ANNOTATIONS = `
  SELECT a.id, a.audio_opfs_path
  FROM annotations a
  JOIN deleted_annotations d ON d.annotation_id = a.id
`;

/** Erase the content of a deleted record. A record that was restored is left alone. */
export function buildPurgeAnnotationSql(id: string): SqlQuery[] {
  const stillDeleted = 'EXISTS (SELECT 1 FROM deleted_annotations WHERE annotation_id = ?)';
  return [
    { sql: `DELETE FROM annotations WHERE id = ? AND ${stillDeleted}`, params: [id, id] },
    {
      sql: `DELETE FROM local_resolved_anchors WHERE annotation_id = ? AND ${stillDeleted}`,
      params: [id, id],
    },
  ];
}

const LAST_BLOCK_SQL = 'COALESCE(lra.local_last_block, lra.local_block_index)';

/** The per-book high-water test: a note is "read past" once the reader has reached its end. */
const READ_PAST_SQL = `(
  ${LAST_BLOCK_SQL} < COALESCE(rp.high_water_block, 0)
  OR (
    ${LAST_BLOCK_SQL} = COALESCE(rp.high_water_block, 0)
    AND COALESCE(lra.local_last_offset, lra.local_end_offset) <= COALESCE(rp.high_water_offset, 0)
  )
)`;

/** Viewer ids as placeholders. An empty list matches nothing, rather than producing `IN ()`. */
function viewerPlaceholders(viewerIds: string[]): { sql: string; params: SqlBindValue[] } {
  const ids = viewerIds.length > 0 ? viewerIds : [''];
  return { sql: ids.map(() => '?').join(', '), params: [...ids] };
}

/**
 * The Spoiler Shield, shared by every note query. A note is visible when the viewer wrote it,
 * when debrief mode is on, or when the reader has already reached it in that note's own book.
 * Inverting it (see buildHiddenCountSql) gives the notes the shield hides.
 */
export function buildShieldPredicate(viewerIds: string[], debrief: boolean): SqlQuery {
  const viewers = viewerPlaceholders(viewerIds);
  const readPastOrUnlocked = `(
    CASE
      WHEN a.unlock_at_block IS NOT NULL THEN COALESCE(rp.high_water_block, 0) >= a.unlock_at_block
      ELSE ${READ_PAST_SQL}
    END
  )`;
  return {
    sql: `(a.author_id IN (${viewers.sql}) OR ? = 1 OR ${readPastOrUnlocked})`,
    params: [...viewers.params, debrief ? 1 : 0],
  };
}

/** Annotations joined to their resolved position in a local book, and to that book's progress. */
const RESOLVED_NOTE_FROM = `
  FROM annotations a
  INNER JOIN local_resolved_anchors lra
    ON lra.annotation_id = a.id
  LEFT JOIN reading_progress rp
    ON rp.cts_hash = lra.local_doc_hash
`;

const NOT_TOMBSTONED_NOTE = `NOT EXISTS (SELECT 1 FROM deleted_annotations x WHERE x.annotation_id = a.id)`;

/** Notes of books still on the shelf. A removed book stays hidden until its undo window passes. */
const LIVE_BOOK_JOIN = `
  INNER JOIN documents d
    ON d.cts_hash = lra.local_doc_hash
  LEFT JOIN document_meta dm
    ON dm.cts_hash = lra.local_doc_hash
`;
const NOT_DELETED_BOOK = `NOT EXISTS (SELECT 1 FROM deleted_documents dd WHERE dd.cts_hash = lra.local_doc_hash)`;

const VISIBLE_NOTE_COLUMNS = `
        a.id,
        a.doc_hash,
        a.group_id,
        a.author_id,
        a.type,
        a.highlight_color,
        a.source_cts_hash,
        a.block_index,
        a.start_offset,
        a.end_offset,
        a.relative_progress,
        a.exact,
        a.prefix,
        a.suffix,
        a.body_text,
        a.audio_opfs_path,
        a.audio_remote_url,
        a.waveform_peaks,
        a.sync_status,
        a.created_at,
        a.parent_id,
        a.updated_at,
        a.hlc,
        a.reactions_json,
        a.transcript_text,
        a.unlock_at_block,
        a.unlock_chapter_title,
        a.signature,
        a.signer_public_jwk,
        a.continuation_json,
        a.continuation_signature,
        lra.local_continuation_json,
        lra.local_doc_hash,
        lra.local_block_index,
        lra.local_start_offset,
        lra.local_end_offset,
        lra.resolution_status`;

export function buildVisibleAnnotationsSql(input: GetVisibleAnnotationsInput): SqlQuery {
  const margin = input.whole_margin;
  const own = viewerPlaceholders([input.current_user_id, ...(margin?.own_ids ?? [])]);
  const shield = buildShieldPredicate(own.params as string[], Boolean(input.debrief_mode));
  const groupIds = margin
    ? [input.group_id, PERSONAL_GROUP_ID, ...margin.kept_group_ids]
    : [input.group_id];
  const groups = groupIds.map(() => '?').join(', ');
  return {
    sql: `
      SELECT ${VISIBLE_NOTE_COLUMNS}
      ${RESOLVED_NOTE_FROM}
      WHERE lra.local_doc_hash = ?
        AND (a.group_id IN (${groups})${margin ? ` OR a.author_id IN (${own.sql})` : ''})
        AND ${LAST_BLOCK_SQL} >= ? AND lra.local_block_index <= ?
        AND ${NOT_TOMBSTONED_NOTE}
        AND ${shield.sql}
      ORDER BY lra.local_block_index ASC, lra.local_start_offset ASC, a.created_at ASC
    `,
    params: [
      input.local_doc_hash,
      ...groupIds,
      ...(margin ? own.params : []),
      input.start_block,
      input.end_block,
      ...shield.params,
    ],
  };
}

/** Every visible note in one book, across circles and the personal margin, for its notebook. */
export function buildBookNotebookSql(input: GetBookNotebookInput): SqlQuery {
  const shield = buildShieldPredicate(input.viewer_ids, Boolean(input.debrief));
  return {
    sql: `
      SELECT ${VISIBLE_NOTE_COLUMNS}
      ${RESOLVED_NOTE_FROM}
      WHERE lra.local_doc_hash = ?
        AND ${NOT_TOMBSTONED_NOTE}
        AND ${shield.sql}
      ORDER BY lra.local_block_index ASC, lra.local_start_offset ASC, a.created_at ASC
    `,
    params: [input.local_doc_hash, ...shield.params],
  };
}

/** Visible notes across every book on the shelf. Each book is shielded by its own progress. */
export function buildAllNotesSql(input: ListAllNotesInput): SqlQuery {
  const shield = buildShieldPredicate(input.viewer_ids, Boolean(input.debrief));
  return {
    sql: `
      SELECT ${VISIBLE_NOTE_COLUMNS},
        d.title AS doc_title,
        dm.author AS doc_author
      ${RESOLVED_NOTE_FROM}
      ${LIVE_BOOK_JOIN}
      WHERE ${NOT_DELETED_BOOK}
        AND ${NOT_TOMBSTONED_NOTE}
        AND ${shield.sql}
      ORDER BY a.created_at DESC, a.id ASC
    `,
    params: shield.params,
  };
}

/** How many of a book's notes, from people other than the viewer, the shield is hiding. */
export function buildHiddenCountSql(input: CountHiddenAnnotationsInput): SqlQuery {
  const shield = buildShieldPredicate(input.viewer_ids, false);
  return {
    sql: `
      SELECT COUNT(*) AS hidden_count
      ${RESOLVED_NOTE_FROM}
      WHERE lra.local_doc_hash = ?
        AND ${NOT_TOMBSTONED_NOTE}
        AND NOT ${shield.sql}
    `,
    params: [input.local_doc_hash, ...shield.params],
  };
}

/** Visible-note totals per book, for the library chips. */
export function buildVisibleCountsByDocSql(input: CountVisibleByDocInput): SqlQuery {
  const shield = buildShieldPredicate(input.viewer_ids, false);
  return {
    sql: `
      SELECT lra.local_doc_hash AS local_doc_hash, COUNT(*) AS note_count
      ${RESOLVED_NOTE_FROM}
      ${LIVE_BOOK_JOIN}
      WHERE ${NOT_DELETED_BOOK}
        AND ${NOT_TOMBSTONED_NOTE}
        AND ${shield.sql}
      GROUP BY lra.local_doc_hash
    `,
    params: shield.params,
  };
}

export function mapRowToNotebookAnnotation(row: Record<string, unknown>): NotebookAnnotation {
  return {
    ...mapRowToVisibleAnnotation(row),
    doc_title: String(row.doc_title ?? ''),
    doc_author: nullableString(row.doc_author),
  };
}

export function buildUpcomingVoicePrefetchSql(input: GetUpcomingVoicePrefetchInput): SqlQuery {
  const lookahead = input.lookahead_blocks ?? 15;
  return {
    sql: `
      SELECT
        a.id AS annotation_id,
        lra.local_block_index,
        a.audio_remote_url
      FROM annotations a
      INNER JOIN local_resolved_anchors lra
        ON lra.annotation_id = a.id
      LEFT JOIN reading_progress rp
        ON rp.cts_hash = lra.local_doc_hash
      WHERE lra.local_doc_hash = ?
        AND a.group_id = ?
        AND a.type = 'voice'
        AND a.audio_opfs_path IS NULL
        AND a.audio_remote_url IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM deleted_annotations x WHERE x.annotation_id = a.id)
        AND ${LAST_BLOCK_SQL} >= COALESCE(rp.high_water_block, 0)
        AND lra.local_block_index <= COALESCE(rp.high_water_block, 0) + ?
      ORDER BY lra.local_block_index ASC, a.created_at ASC
    `,
    params: [input.local_doc_hash, input.group_id, lookahead],
  };
}

export function buildMarkAudioCachedSql(input: MarkAudioCachedInput): SqlQuery {
  return {
    sql: `
      UPDATE annotations
      SET audio_opfs_path = ?
      WHERE id = ?
    `,
    params: [input.audio_opfs_path, input.annotation_id],
  };
}

export function buildChapterHotspotsSql(input: GetChapterHotspotsInput): SqlQuery {
  const limit = input.limit ?? 8;
  return {
    sql: `
      SELECT
        lra.local_block_index AS local_block_index,
        COUNT(DISTINCT a.author_id) AS distinct_authors,
        COUNT(*) AS annotation_count
      FROM annotations a
      INNER JOIN local_resolved_anchors lra
        ON lra.annotation_id = a.id
      WHERE lra.local_doc_hash = ?
        AND a.group_id = ?
        AND lra.local_block_index BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM deleted_annotations x WHERE x.annotation_id = a.id)
      GROUP BY lra.local_block_index
      ORDER BY distinct_authors DESC, annotation_count DESC, lra.local_block_index ASC
      LIMIT ?
    `,
    params: [
      input.local_doc_hash,
      input.group_id,
      input.start_block,
      input.end_block,
      limit,
    ],
  };
}

export function mapRowToStoredDocument(row: Record<string, unknown>): StoredDocumentWithProgress {
  let shingleSignature: number[] = [];
  if (typeof row.shingle_signature === 'string') {
    try {
      const parsed = JSON.parse(row.shingle_signature);
      if (Array.isArray(parsed)) shingleSignature = parsed as number[];
    } catch {
      shingleSignature = [];
    }
  }
  return {
    cts_hash: String(row.cts_hash),
    title: String(row.title),
    opfs_cts_path: String(row.opfs_cts_path),
    total_blocks: Number(row.total_blocks),
    shingle_signature: shingleSignature,
    created_at: Number(row.created_at),
    high_water_block: Number(row.high_water_block ?? 0),
    high_water_offset: Number(row.high_water_offset ?? 0),
    progress_updated_at: Number(row.progress_updated_at ?? row.created_at),
    ...(typeof row.sample_id === 'string' ? { sample_id: row.sample_id } : {}),
    author: nullableString(row.author),
    language: nullableString(row.language),
    cover_asset_id: nullableString(row.cover_asset_id),
    progress_pct: row.progress_pct == null ? null : Number(row.progress_pct),
    finished_at: row.finished_at == null ? null : Number(row.finished_at),
    last_opened_at: row.last_opened_at == null ? null : Number(row.last_opened_at),
  };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function mapRowToVisibleAnnotation(row: Record<string, unknown>): VisibleAnnotation {
  const passage = passageFields({
    continuation: parseJson(row.continuation_json),
    continuation_signature: row.continuation_signature,
  });
  const localContinuation = sanitizeResolvedContinuation(parseJson(row.local_continuation_json));

  let waveformPeaks: Uint8Array | undefined;
  if (row.waveform_peaks instanceof Uint8Array) {
    waveformPeaks = row.waveform_peaks;
  } else if (ArrayBuffer.isView(row.waveform_peaks)) {
    const view = row.waveform_peaks as ArrayBufferView;
    waveformPeaks = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }

  let reactions: Record<string, string[]> | undefined;
  if (typeof row.reactions_json === 'string' && row.reactions_json) {
    try {
      const parsed = JSON.parse(row.reactions_json) as Record<string, string[]>;
      if (parsed && typeof parsed === 'object') reactions = parsed;
    } catch {
      reactions = undefined;
    }
  }

  return {
    id: String(row.id),
    doc_hash: String(row.doc_hash),
    group_id: String(row.group_id),
    author_id: String(row.author_id),
    type: row.type as VisibleAnnotation['type'],
    ...(row.highlight_color != null
      ? { highlight_color: String(row.highlight_color) as HighlightColor }
      : {}),
    anchor: {
      source_cts_hash: String(row.source_cts_hash),
      block_index: Number(row.block_index),
      start_offset: Number(row.start_offset),
      end_offset: Number(row.end_offset),
      relative_progress: Number(row.relative_progress),
      exact: String(row.exact),
      prefix: String(row.prefix),
      suffix: String(row.suffix),
    },
    body_text: row.body_text != null ? String(row.body_text) : undefined,
    audio_opfs_path: row.audio_opfs_path != null ? String(row.audio_opfs_path) : undefined,
    audio_remote_url: row.audio_remote_url != null ? String(row.audio_remote_url) : undefined,
    waveform_peaks: waveformPeaks,
    created_at: Number(row.created_at),
    ...(row.parent_id != null ? { parent_id: String(row.parent_id) } : {}),
    ...(row.updated_at != null ? { updated_at: Number(row.updated_at) } : {}),
    ...(row.hlc != null ? { hlc: String(row.hlc) } : {}),
    ...(reactions ? { reactions } : {}),
    ...(row.transcript_text != null ? { transcript_text: String(row.transcript_text) } : {}),
    ...(row.unlock_at_block != null ? { unlock_at_block: Number(row.unlock_at_block) } : {}),
    ...(row.unlock_chapter_title != null
      ? { unlock_chapter_title: String(row.unlock_chapter_title) }
      : {}),
    ...(row.signature != null ? { signature: String(row.signature) } : {}),
    ...(typeof row.signer_public_jwk === 'string' && row.signer_public_jwk
      ? { signer_public_jwk: JSON.parse(row.signer_public_jwk) as JsonWebKey }
      : {}),
    ...passage,
    ...(localContinuation ? { local_continuation: localContinuation } : {}),
    sync_status: String(row.sync_status ?? 'local'),
    local_doc_hash: String(row.local_doc_hash),
    local_block_index: Number(row.local_block_index),
    local_start_offset: Number(row.local_start_offset),
    local_end_offset: Number(row.local_end_offset),
    resolution_status: row.resolution_status as VisibleAnnotation['resolution_status'],
  };
}

export function mapRowToVoicePrefetch(row: Record<string, unknown>): VoicePrefetchItem {
  return {
    annotation_id: String(row.annotation_id),
    local_block_index: Number(row.local_block_index),
    audio_remote_url: String(row.audio_remote_url),
  };
}

export function mapRowToHotspot(row: Record<string, unknown>): ChapterHotspot {
  return {
    local_block_index: Number(row.local_block_index),
    distinct_authors: Number(row.distinct_authors),
    annotation_count: Number(row.annotation_count),
  };
}

// --- Outbox & Delta Sync ---

export function buildEnqueueOutboxSql(
  input: EnqueueOutboxInput,
  id: string,
  now = Date.now()
): SqlQuery {
  return {
    // enqueue_seq is a local monotonic counter (MAX+1, assigned in this same
    // statement under the storage worker's single writer) so every enqueue —
    // including a conflicting re-enqueue of the same op id — becomes the newest
    // intent and sorts last in the drain order. The ON CONFLICT arm takes the
    // freshly computed excluded.enqueue_seq rather than keeping the old slot.
    sql: `
      INSERT INTO sync_outbox (id, group_id, annotation_id, op_type, payload_json, attempts, next_retry_at, created_at, enqueue_seq)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?, (SELECT COALESCE(MAX(enqueue_seq), 0) + 1 FROM sync_outbox))
      ON CONFLICT(id) DO UPDATE SET
        op_type = excluded.op_type,
        payload_json = excluded.payload_json,
        attempts = 0,
        next_retry_at = 0,
        created_at = excluded.created_at,
        enqueue_seq = excluded.enqueue_seq
    `,
    params: [id, input.group_id, input.annotation_id, input.op_type, input.payload_json, input.created_at ?? now],
  };
}

export function buildListDueOutboxSql(groupId: string, now = Date.now()): SqlQuery {
  return {
    sql: `
      SELECT id, group_id, annotation_id, op_type, payload_json, attempts, next_retry_at, created_at, enqueue_seq
      FROM sync_outbox
      WHERE group_id = ? AND next_retry_at <= ?
      ORDER BY enqueue_seq ASC, created_at ASC, id ASC
    `,
    params: [groupId, now],
  };
}

export function mapRowToOutboxEntry(row: Record<string, unknown>): OutboxEntry {
  return {
    id: String(row.id),
    group_id: String(row.group_id),
    annotation_id: String(row.annotation_id),
    op_type: row.op_type === 'delete' ? 'delete' : 'upsert',
    payload_json: String(row.payload_json),
    attempts: Number(row.attempts ?? 0),
    next_retry_at: Number(row.next_retry_at ?? 0),
    created_at: Number(row.created_at ?? 0),
    enqueue_seq: Number(row.enqueue_seq ?? 0),
  };
}

export function buildAckOutboxSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM sync_outbox WHERE id = ?', params: [id] };
}

export function buildMarkAnnotationSyncedSql(annotationId: string): SqlQuery {
  return {
    sql: `UPDATE annotations SET sync_status = 'synced' WHERE id = ?`,
    params: [annotationId],
  };
}

export function buildFailOutboxSql(id: string, nextRetryAt: number): SqlQuery {
  return {
    sql: `UPDATE sync_outbox SET attempts = attempts + 1, next_retry_at = ? WHERE id = ?`,
    params: [nextRetryAt, id],
  };
}

/**
 * True when this device has a local delete for the annotation still waiting
 * in the outbox. A cursor-reset replay must not restore such a note before
 * the delete drains (see applyInboundAnnotation in useGroupSync.ts).
 */
export function buildHasPendingDeleteSql(annotationId: string): SqlQuery {
  return {
    sql: "SELECT 1 FROM sync_outbox WHERE annotation_id = ? AND op_type = 'delete' LIMIT 1",
    params: [annotationId],
  };
}

export function buildGetSyncCursorSql(groupId: string): SqlQuery {
  return {
    sql: 'SELECT last_seq FROM sync_cursors WHERE group_id = ?',
    params: [groupId],
  };
}

export function buildSetSyncCursorSql(groupId: string, lastSeq: number, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO sync_cursors (group_id, last_seq, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        last_seq = MAX(sync_cursors.last_seq, excluded.last_seq),
        updated_at = excluded.updated_at
    `,
    params: [groupId, lastSeq, now],
  };
}

/**
 * Reset every group's durable cursor to zero, so the next delta pull replays
 * from the start. This deliberately bypasses the MAX guard in
 * buildSetSyncCursorSql: it is the explicit escape hatch used on unblock,
 * where notes filtered out while their author was blocked sit behind the
 * cursor and can only be recovered by pulling from zero again.
 */
export function buildResetSyncCursorsSql(now = Date.now()): SqlQuery {
  return {
    sql: 'UPDATE sync_cursors SET last_seq = 0, updated_at = ?',
    params: [now],
  };
}

// --- FTS5 Indexing & Search ---

/** Quote user tokens for safe FTS5 MATCH queries (prevents syntax errors on punctuation). */
export function buildSafeFtsQuery(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, '').trim())
    .filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' ');
}

export function buildDeleteDocBlocksFtsSql(ctsHash: string): SqlQuery {
  return { sql: 'DELETE FROM blocks_fts WHERE cts_hash = ?', params: [ctsHash] };
}

export function buildInsertBlockFtsSql(
  ctsHash: string,
  blockIndex: number,
  chapterIndex: number,
  text: string
): SqlQuery {
  return {
    sql: 'INSERT INTO blocks_fts (cts_hash, block_index, chapter_index, text) VALUES (?, ?, ?, ?)',
    params: [ctsHash, blockIndex, chapterIndex, text],
  };
}

export function buildDeleteNoteFtsSql(annotationId: string): SqlQuery {
  return { sql: 'DELETE FROM notes_fts WHERE annotation_id = ?', params: [annotationId] };
}

export function buildInsertNoteFtsSql(
  annotationId: string,
  localDocHash: string,
  text: string
): SqlQuery {
  return {
    sql: 'INSERT INTO notes_fts (annotation_id, local_doc_hash, text) VALUES (?, ?, ?)',
    params: [annotationId, localDocHash, text],
  };
}

export function buildSearchBlocksFtsSql(
  ftsQuery: string,
  ctsHash?: string,
  limit = 20
): SqlQuery {
  const docFilter = ctsHash ? 'AND bf.cts_hash = ?' : '';
  const params: SqlBindValue[] = [ftsQuery];
  if (ctsHash) params.push(ctsHash);
  params.push(limit);

  return {
    sql: `
      SELECT
        bf.cts_hash,
        d.title AS doc_title,
        bf.block_index,
        bf.chapter_index,
        snippet(blocks_fts, 3, '<<', '>>', '...', 18) AS snippet
      FROM blocks_fts bf
      INNER JOIN documents d ON d.cts_hash = bf.cts_hash
      WHERE blocks_fts MATCH ?
        ${docFilter}
        AND NOT EXISTS (SELECT 1 FROM deleted_documents dd WHERE dd.cts_hash = bf.cts_hash)
      ORDER BY rank
      LIMIT ?
    `,
    params,
  };
}

export function buildSearchNotesFtsSql(
  ftsQuery: string,
  viewerIds: string[],
  ctsHash?: string,
  limit = 20
): SqlQuery {
  const shield = buildShieldPredicate(viewerIds, false);
  const docFilter = ctsHash ? 'AND nf.local_doc_hash = ?' : '';
  const params: SqlBindValue[] = [ftsQuery];
  if (ctsHash) params.push(ctsHash);
  params.push(...shield.params, limit);

  return {
    sql: `
      SELECT
        nf.annotation_id,
        nf.local_doc_hash AS cts_hash,
        d.title AS doc_title,
        lra.local_block_index AS block_index,
        a.author_id,
        snippet(notes_fts, 2, '<<', '>>', '...', 18) AS snippet
      FROM notes_fts nf
      INNER JOIN annotations a ON a.id = nf.annotation_id
      INNER JOIN local_resolved_anchors lra ON lra.annotation_id = a.id
      INNER JOIN documents d ON d.cts_hash = nf.local_doc_hash
      LEFT JOIN reading_progress rp ON rp.cts_hash = lra.local_doc_hash
      WHERE notes_fts MATCH ?
        ${docFilter}
        AND NOT EXISTS (SELECT 1 FROM deleted_annotations x WHERE x.annotation_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM deleted_documents dd WHERE dd.cts_hash = nf.local_doc_hash)
        AND ${shield.sql}
      ORDER BY rank
      LIMIT ?
    `,
    params,
  };
}

export function mapRowToBlockSearchHit(row: Record<string, unknown>): SearchHit {
  return {
    kind: 'block',
    cts_hash: String(row.cts_hash),
    doc_title: String(row.doc_title ?? ''),
    block_index: Number(row.block_index),
    chapter_index: Number(row.chapter_index),
    snippet: String(row.snippet ?? ''),
  };
}

export function mapRowToNoteSearchHit(row: Record<string, unknown>): SearchHit {
  return {
    kind: 'note',
    cts_hash: String(row.cts_hash),
    doc_title: String(row.doc_title ?? ''),
    block_index: Number(row.block_index),
    annotation_id: String(row.annotation_id),
    author_id: String(row.author_id ?? ''),
    snippet: String(row.snippet ?? ''),
  };
}

// --- Reactions, Predictions, Telemetry, Group Keys ---

export function buildUpdateAnnotationReactionsSql(
  annotationId: string,
  reactionsJson: string,
  hlc: string,
  updatedAt: number
): SqlQuery {
  return {
    sql: `
      UPDATE annotations
      SET reactions_json = ?, hlc = ?, updated_at = ?, sync_status = 'local'
      WHERE id = ?
    `,
    params: [reactionsJson, hlc, updatedAt, annotationId],
  };
}

export function buildNewlyUnsealedPredictionsSql(input: {
  local_doc_hash: string;
  group_id: string;
  prev_high_water: number;
  next_high_water: number;
  current_user_id: string;
}): SqlQuery {
  return {
    sql: `
      SELECT ${VISIBLE_NOTE_COLUMNS}
      ${RESOLVED_NOTE_FROM}
      WHERE lra.local_doc_hash = ?
        AND a.group_id = ?
        AND a.unlock_at_block IS NOT NULL
        AND a.unlock_at_block > ?
        AND a.unlock_at_block <= ?
        AND ${NOT_TOMBSTONED_NOTE}
        AND a.author_id != ?
      ORDER BY a.unlock_at_block ASC, a.created_at ASC
    `,
    params: [
      input.local_doc_hash,
      input.group_id,
      input.prev_high_water,
      input.next_high_water,
      input.current_user_id,
    ],
  };
}

export function buildUpsertTelemetrySql(
  ctsHash: string,
  blockIndex: number,
  dwellMs: number,
  rereadCount: number,
  now = Date.now()
): SqlQuery {
  return {
    sql: `
      INSERT INTO reading_telemetry (cts_hash, block_index, dwell_ms, reread_count, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(cts_hash, block_index) DO UPDATE SET
        dwell_ms = reading_telemetry.dwell_ms + excluded.dwell_ms,
        reread_count = reading_telemetry.reread_count + excluded.reread_count,
        updated_at = excluded.updated_at
    `,
    params: [ctsHash, blockIndex, dwellMs, rereadCount, now],
  };
}

export function buildListTelemetrySql(ctsHash: string): SqlQuery {
  return {
    sql: `
      SELECT cts_hash, block_index, dwell_ms, reread_count, updated_at
      FROM reading_telemetry
      WHERE cts_hash = ?
      ORDER BY block_index ASC
    `,
    params: [ctsHash],
  };
}

export function mapRowToTelemetryEntry(row: Record<string, unknown>): TelemetryEntry {
  return {
    cts_hash: String(row.cts_hash),
    block_index: Number(row.block_index),
    dwell_ms: Number(row.dwell_ms ?? 0),
    reread_count: Number(row.reread_count ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  };
}

export function buildSaveGroupKeySql(groupId: string, keyB64: string, now = Date.now()): SqlQuery {
  return {
    sql: `
      INSERT INTO group_keys (group_id, key_b64, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET key_b64 = excluded.key_b64
    `,
    params: [groupId, keyB64, now],
  };
}

export function buildGetGroupKeySql(groupId: string): SqlQuery {
  return {
    sql: 'SELECT key_b64 FROM group_keys WHERE group_id = ?',
    params: [groupId],
  };
}

// --- CRDT Reactions, Device Identity, Passage Links, Vault ---

export function buildUpsertReactionOpSql(
  annotationId: string,
  userId: string,
  emoji: string,
  active: boolean,
  hlc: string
): SqlQuery {
  return {
    sql: `
      INSERT INTO annotation_reactions (annotation_id, user_id, emoji, active, hlc)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(annotation_id, user_id, emoji) DO UPDATE SET
        active = CASE WHEN excluded.hlc > annotation_reactions.hlc THEN excluded.active ELSE annotation_reactions.active END,
        hlc = CASE WHEN excluded.hlc > annotation_reactions.hlc THEN excluded.hlc ELSE annotation_reactions.hlc END
    `,
    params: [annotationId, userId, emoji, active ? 1 : 0, hlc],
  };
}

export function buildListAnnotationReactionOpsSql(annotationId: string): SqlQuery {
  return {
    sql: `
      SELECT annotation_id, user_id, emoji, active, hlc
      FROM annotation_reactions
      WHERE annotation_id = ?
    `,
    params: [annotationId],
  };
}

export function buildSaveDeviceIdentitySql(identity: StoredDeviceIdentity): SqlQuery {
  return {
    sql: `
      INSERT INTO device_identity (id, public_jwk, private_jwk, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        public_jwk = excluded.public_jwk,
        private_jwk = excluded.private_jwk,
        fingerprint = excluded.fingerprint
    `,
    params: [
      identity.id,
      JSON.stringify(identity.public_jwk),
      JSON.stringify(identity.private_jwk),
      identity.fingerprint,
      identity.created_at,
    ],
  };
}

export function buildGetDeviceIdentitySql(): SqlQuery {
  return {
    sql: 'SELECT id, public_jwk, private_jwk, fingerprint, created_at FROM device_identity LIMIT 1',
    params: [],
  };
}

export function mapRowToDeviceIdentity(row: Record<string, unknown>): StoredDeviceIdentity {
  return {
    id: String(row.id),
    public_jwk: JSON.parse(String(row.public_jwk)) as JsonWebKey,
    private_jwk: JSON.parse(String(row.private_jwk)) as JsonWebKey,
    fingerprint: String(row.fingerprint),
    created_at: Number(row.created_at),
  };
}

export function buildCreatePassageLinkSql(link: PassageLink): SqlQuery {
  return {
    sql: `
      INSERT OR REPLACE INTO passage_links (
        id, from_doc_hash, from_block_index, from_exact, to_doc_hash, to_block_index, to_exact, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    params: [
      link.id,
      link.from_doc_hash,
      link.from_block_index,
      link.from_exact,
      link.to_doc_hash,
      link.to_block_index,
      link.to_exact,
      link.note ?? null,
      link.created_at,
    ],
  };
}

export function buildListPassageLinksSql(docHash?: string): SqlQuery {
  if (docHash) {
    return {
      sql: `
        SELECT * FROM passage_links
        WHERE from_doc_hash = ? OR to_doc_hash = ?
        ORDER BY created_at DESC
      `,
      params: [docHash, docHash],
    };
  }
  return {
    sql: 'SELECT * FROM passage_links ORDER BY created_at DESC',
    params: [],
  };
}

export function buildDeletePassageLinkSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM passage_links WHERE id = ?', params: [id] };
}

export function mapRowToPassageLink(row: Record<string, unknown>): PassageLink {
  return {
    id: String(row.id),
    from_doc_hash: String(row.from_doc_hash),
    from_block_index: Number(row.from_block_index),
    from_exact: String(row.from_exact),
    to_doc_hash: String(row.to_doc_hash),
    to_block_index: Number(row.to_block_index),
    to_exact: String(row.to_exact),
    ...(row.note != null ? { note: String(row.note) } : {}),
    created_at: Number(row.created_at),
  };
}

export function buildSaveVaultConfigSql(config: VaultConfig): SqlQuery {
  return {
    sql: `
      INSERT INTO vault_config (id, vault_id, key_b64, last_seq, updated_at)
      VALUES ('primary', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        vault_id = excluded.vault_id,
        key_b64 = excluded.key_b64,
        last_seq = excluded.last_seq,
        updated_at = excluded.updated_at
    `,
    params: [config.vault_id, config.key_b64, config.last_seq, config.updated_at],
  };
}

export function buildGetVaultConfigSql(): SqlQuery {
  return {
    sql: "SELECT vault_id, key_b64, last_seq, updated_at FROM vault_config WHERE id = 'primary'",
    params: [],
  };
}

export function buildSetVaultCursorSql(lastSeq: number, now = Date.now()): SqlQuery {
  return {
    sql: "UPDATE vault_config SET last_seq = MAX(last_seq, ?), updated_at = ? WHERE id = 'primary'",
    params: [lastSeq, now],
  };
}

export function mapRowToVaultConfig(row: Record<string, unknown>): VaultConfig {
  return {
    vault_id: String(row.vault_id),
    key_b64: String(row.key_b64),
    last_seq: Number(row.last_seq ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  };
}

// --- Bookmarks ---

export function buildListBookmarksSql(ctsHash: string): SqlQuery {
  return {
    sql: `
      SELECT id, cts_hash, block_index, chapter_index, chapter_title, snippet, created_at
      FROM bookmarks
      WHERE cts_hash = ?
      ORDER BY block_index ASC, created_at ASC
    `,
    params: [ctsHash],
  };
}

/** Every ribbon across the library, newest first, so the shelf can show where you left marks. */
export function buildListAllBookmarksSql(): SqlQuery {
  return {
    sql: `
      SELECT id, cts_hash, block_index, chapter_index, chapter_title, snippet, created_at
      FROM bookmarks
      ORDER BY created_at DESC, block_index ASC
    `,
    params: [],
  };
}

/** The ribbon is one per block, so a second tap finds the existing row to remove. */
export function buildFindBookmarkAtSql(ctsHash: string, blockIndex: number): SqlQuery {
  return {
    sql: `
      SELECT id, cts_hash, block_index, chapter_index, chapter_title, snippet, created_at
      FROM bookmarks
      WHERE cts_hash = ? AND block_index = ?
      LIMIT 1
    `,
    params: [ctsHash, blockIndex],
  };
}

export function buildSaveBookmarkSql(bookmark: Bookmark): SqlQuery {
  return {
    sql: `
      INSERT INTO bookmarks (id, cts_hash, block_index, chapter_index, chapter_title, snippet, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        chapter_index = excluded.chapter_index,
        chapter_title = excluded.chapter_title,
        snippet = excluded.snippet
    `,
    params: [
      bookmark.id,
      bookmark.cts_hash,
      bookmark.block_index,
      bookmark.chapter_index,
      bookmark.chapter_title ?? null,
      bookmark.snippet,
      bookmark.created_at,
    ],
  };
}

export function buildDeleteBookmarkSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM bookmarks WHERE id = ?', params: [id] };
}

export function mapRowToBookmark(row: Record<string, unknown>): Bookmark {
  return {
    id: String(row.id),
    cts_hash: String(row.cts_hash),
    block_index: Number(row.block_index),
    chapter_index: Number(row.chapter_index),
    chapter_title: row.chapter_title != null ? String(row.chapter_title) : null,
    snippet: String(row.snippet ?? ''),
    created_at: Number(row.created_at ?? 0),
  };
}

// --- Reading activity & daily streaks ---

/** Adds this flush's seconds and blocks to the day's row, creating it on first read. */
export function buildRecordReadingActivitySql(
  input: RecordReadingActivityInput,
  now = Date.now()
): SqlQuery {
  const seconds = Number.isFinite(input.seconds_delta)
    ? Math.max(0, Math.trunc(input.seconds_delta))
    : 0;
  const blocks = Number.isFinite(input.blocks_delta)
    ? Math.max(0, Math.trunc(input.blocks_delta))
    : 0;
  return {
    sql: `
      INSERT INTO reading_daily_log (day_key, seconds_read, blocks_read, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(day_key) DO UPDATE SET
        seconds_read = reading_daily_log.seconds_read + excluded.seconds_read,
        blocks_read = reading_daily_log.blocks_read + excluded.blocks_read,
        updated_at = excluded.updated_at
    `,
    params: [input.day_key, seconds, blocks, now],
  };
}

export function buildReadingStatsSql(todayKey: string): SqlQuery {
  return {
    sql: `
      SELECT
        COALESCE((SELECT SUM(seconds_read) FROM reading_daily_log), 0) AS total_seconds,
        COALESCE(
          (SELECT seconds_read FROM reading_daily_log WHERE day_key = ?),
          0
        ) AS today_seconds,
        COALESCE(
          (
            SELECT COUNT(*)
            FROM document_meta dm
            WHERE dm.finished_at IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM deleted_documents dd WHERE dd.cts_hash = dm.cts_hash
              )
          ),
          0
        ) AS books_finished
    `,
    params: [todayKey],
  };
}

export function buildReadingDayKeysSql(): SqlQuery {
  return {
    sql: 'SELECT day_key FROM reading_daily_log ORDER BY day_key ASC',
    params: [],
  };
}

export function mapRowToReadingStats(
  row: Record<string, unknown>,
  dayKeys: string[],
  todayKey: string
): ReadingStats {
  const streak = computeStreakDays(dayKeys, todayKey);
  return {
    currentStreak: streak.current,
    longestStreak: streak.longest,
    totalSeconds: Number(row.total_seconds ?? 0),
    booksFinished: Number(row.books_finished ?? 0),
    todaySeconds: Number(row.today_seconds ?? 0),
  };
}

// --- Custom shelves / collections ---

export const SQL_LIST_SHELVES = `
  SELECT id, name, created_at
  FROM shelves
  ORDER BY created_at ASC, name COLLATE NOCASE ASC
`;

export const SQL_LIST_BOOK_SHELVES = `
  SELECT shelf_id, cts_hash
  FROM book_shelves
  ORDER BY added_at ASC, shelf_id ASC
`;

export function mapRowToShelf(row: Record<string, unknown>): Shelf {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    created_at: Number(row.created_at ?? 0),
  };
}

/** The chip strip and the picker both need the same book-id to shelf-id mapping. */
export function mapRowsToBookShelfMap(
  rows: Array<Record<string, unknown>>
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const row of rows) {
    const ctsHash = String(row.cts_hash);
    const shelfId = String(row.shelf_id);
    if (!ctsHash || !shelfId) continue;
    const list = map[ctsHash] ?? [];
    if (!list.includes(shelfId)) list.push(shelfId);
    map[ctsHash] = list;
  }
  return map;
}

export function buildFindShelfByNameSql(name: string): SqlQuery {
  return {
    sql: 'SELECT id, name, created_at FROM shelves WHERE name = ? LIMIT 1',
    params: [name],
  };
}

export function buildCreateShelfSql(shelf: Shelf): SqlQuery {
  return {
    sql: 'INSERT INTO shelves (id, name, created_at) VALUES (?, ?, ?)',
    params: [shelf.id, shelf.name, shelf.created_at],
  };
}

/** Removing a shelf also removes its membership rows, but never the books themselves. */
export function buildDeleteShelfSqls(id: string): SqlQuery[] {
  return [
    { sql: 'DELETE FROM book_shelves WHERE shelf_id = ?', params: [id] },
    { sql: 'DELETE FROM shelves WHERE id = ?', params: [id] },
  ];
}

export function buildClearBookShelvesSql(ctsHash: string): SqlQuery {
  return { sql: 'DELETE FROM book_shelves WHERE cts_hash = ?', params: [ctsHash] };
}

export function buildInsertBookShelfSql(
  shelfId: string,
  ctsHash: string,
  now = Date.now()
): SqlQuery {
  return {
    sql: `
      INSERT INTO book_shelves (shelf_id, cts_hash, added_at)
      VALUES (?, ?, ?)
      ON CONFLICT(shelf_id, cts_hash) DO NOTHING
    `,
    params: [shelfId, ctsHash, now],
  };
}

/** The metadata editor renames the shelf card without touching its EPUB facts. */
export function buildUpdateDocumentTitleSql(ctsHash: string, title: string): SqlQuery {
  return { sql: 'UPDATE documents SET title = ? WHERE cts_hash = ?', params: [title, ctsHash] };
}
// --- Companion reading records & imports (v8) ---
//
// Builders/mappers for reading_records, import_sources, import_batches, and
// imported_highlights. The transactional commit/undo engine that sequences
// these statements lives in readingImportStorage.ts; builders here take
// fully-normalized rows so the engine's merge logic stays in one place and
// undo snapshots (full before-images) round-trip exactly.

function parseJsonObject<T>(value: unknown): T | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function parseJsonStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

const READING_RECORD_COLUMNS = [
  'id', 'title', 'author', 'identifiers_json', 'linked_doc_hash', 'cover_asset_id',
  'cover_style_json', 'status', 'source_progress_json', 'import_source_id',
  'created_at', 'updated_at', 'hlc', 'deleted_at',
] as const;

const READING_RECORD_SELECT = `
  SELECT
    r.id AS id,
    r.title AS title,
    r.author AS author,
    r.identifiers_json AS identifiers_json,
    r.linked_doc_hash AS linked_doc_hash,
    r.cover_asset_id AS cover_asset_id,
    r.cover_style_json AS cover_style_json,
    r.status AS status,
    r.source_progress_json AS source_progress_json,
    r.import_source_id AS import_source_id,
    r.created_at AS created_at,
    r.updated_at AS updated_at,
    r.hlc AS hlc,
    r.deleted_at AS deleted_at,
    (SELECT COUNT(*) FROM imported_highlights h WHERE h.record_id = r.id) AS highlight_count,
    (SELECT COUNT(*) FROM imported_highlights h
      WHERE h.record_id = r.id AND h.materialized_annotation_ids_json <> '[]') AS placed_highlight_count,
    d.title AS linked_document_title,
    CASE WHEN d.cts_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM deleted_documents x WHERE x.cts_hash = r.linked_doc_hash)
    THEN 1 ELSE 0 END AS linked_document_available
  FROM reading_records r
  LEFT JOIN documents d ON d.cts_hash = r.linked_doc_hash
`;

export function mapRowToReadingRecordFields(row: Record<string, unknown>): ReadingRecordFields {
  return {
    id: String(row.id),
    title: String(row.title ?? ''),
    author: nullableString(row.author),
    identifiers: parseJsonObject<Record<string, string>>(row.identifiers_json),
    linked_doc_hash: nullableString(row.linked_doc_hash),
    cover_asset_id: nullableString(row.cover_asset_id),
    cover_style: parseJsonObject<Record<string, unknown>>(row.cover_style_json),
    status: String(row.status ?? 'reading'),
    source_progress: parseJsonObject<SourceProgress>(row.source_progress_json),
    import_source_id: nullableString(row.import_source_id),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    hlc: nullableString(row.hlc),
    deleted_at: row.deleted_at == null ? null : Number(row.deleted_at),
  };
}

export function mapRowToStoredReadingRecord(row: Record<string, unknown>): StoredReadingRecord {
  return {
    ...mapRowToReadingRecordFields(row),
    highlight_count: Number(row.highlight_count ?? 0),
    placed_highlight_count: Number(row.placed_highlight_count ?? 0),
    linked_document_title: nullableString(row.linked_document_title),
    linked_document_available: Number(row.linked_document_available ?? 0) === 1,
  };
}

export function buildListReadingRecordsSql(includeDeleted = false): SqlQuery {
  return {
    sql: `${READING_RECORD_SELECT}
      WHERE (? = 1 OR r.deleted_at IS NULL)
      ORDER BY r.updated_at DESC, r.id ASC`,
    params: [includeDeleted ? 1 : 0],
  };
}

export function buildGetReadingRecordSql(id: string, includeDeleted = false): SqlQuery {
  return {
    sql: `${READING_RECORD_SELECT}
      WHERE r.id = ? AND (? = 1 OR r.deleted_at IS NULL)
      LIMIT 1`,
    params: [id, includeDeleted ? 1 : 0],
  };
}

/** The raw stored row including soft-deleted rows (engine reads before-images from this). */
export function buildGetReadingRecordRowSql(id: string): SqlQuery {
  return {
    sql: `SELECT ${READING_RECORD_COLUMNS.join(', ')} FROM reading_records WHERE id = ?`,
    params: [id],
  };
}

export function buildGetReadingRecordByDocumentHashSql(linkedDocHash: string): SqlQuery {
  return {
    sql: `${READING_RECORD_SELECT}
      WHERE r.linked_doc_hash = ? AND r.deleted_at IS NULL
      ORDER BY r.id ASC
      LIMIT 1`,
    params: [linkedDocHash],
  };
}

export function buildUpsertReadingRecordRowSql(row: ReadingRecordFields): SqlQuery {
  return {
    sql: `
      INSERT INTO reading_records (${READING_RECORD_COLUMNS.join(', ')})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        author = excluded.author,
        identifiers_json = excluded.identifiers_json,
        linked_doc_hash = excluded.linked_doc_hash,
        cover_asset_id = excluded.cover_asset_id,
        cover_style_json = excluded.cover_style_json,
        status = excluded.status,
        source_progress_json = excluded.source_progress_json,
        import_source_id = excluded.import_source_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        hlc = excluded.hlc,
        deleted_at = excluded.deleted_at
    `,
    params: [
      row.id,
      row.title,
      row.author,
      row.identifiers ? JSON.stringify(row.identifiers) : null,
      row.linked_doc_hash,
      row.cover_asset_id,
      row.cover_style ? JSON.stringify(row.cover_style) : null,
      row.status,
      row.source_progress ? JSON.stringify(row.source_progress) : null,
      row.import_source_id,
      row.created_at,
      row.updated_at,
      row.hlc,
      row.deleted_at,
    ],
  };
}

/** Hard delete; only the undo engine uses this, for rows the batch created. */
export function buildDeleteReadingRecordRowSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM reading_records WHERE id = ?', params: [id] };
}

export function buildSoftDeleteReadingRecordSql(id: string, now: number, hlc: string): SqlQuery {
  return {
    sql: `UPDATE reading_records SET deleted_at = ?, updated_at = ?, hlc = ?
          WHERE id = ? AND deleted_at IS NULL`,
    params: [now, now, hlc, id],
  };
}

export function buildRestoreReadingRecordSql(id: string, now: number, hlc: string): SqlQuery {
  return {
    sql: `UPDATE reading_records SET deleted_at = NULL, updated_at = ?, hlc = ?
          WHERE id = ? AND deleted_at IS NOT NULL`,
    params: [now, hlc, id],
  };
}

/** Document purge only: the record and its highlights survive; the link does not. */
export function buildClearReadingRecordLinkSql(linkedDocHash: string, now: number, hlc: string): SqlQuery {
  return {
    sql: `UPDATE reading_records
          SET linked_doc_hash = NULL, updated_at = ?, hlc = ?
          WHERE linked_doc_hash = ?`,
    params: [now, hlc, linkedDocHash],
  };
}

const IMPORT_SOURCE_COLUMNS = [
  'id', 'kind', 'label', 'metadata_json', 'cursor_json', 'created_at', 'updated_at', 'hlc',
] as const;

export function mapRowToImportSource(row: Record<string, unknown>): StoredImportSource {
  return {
    id: String(row.id),
    kind: String(row.kind ?? ''),
    label: nullableString(row.label),
    metadata: parseJsonObject<Record<string, unknown>>(row.metadata_json),
    cursor: parseJsonObject<Record<string, unknown>>(row.cursor_json),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    hlc: nullableString(row.hlc),
  };
}

export function buildGetImportSourceSql(id: string): SqlQuery {
  return {
    sql: `SELECT ${IMPORT_SOURCE_COLUMNS.join(', ')} FROM import_sources WHERE id = ?`,
    params: [id],
  };
}

export const SQL_LIST_IMPORT_SOURCES = `
  SELECT ${IMPORT_SOURCE_COLUMNS.join(', ')}
  FROM import_sources
  ORDER BY created_at ASC, id ASC
`;

export function buildUpsertImportSourceRowSql(row: StoredImportSource): SqlQuery {
  return {
    sql: `
      INSERT INTO import_sources (${IMPORT_SOURCE_COLUMNS.join(', ')})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        label = excluded.label,
        metadata_json = excluded.metadata_json,
        cursor_json = excluded.cursor_json,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        hlc = excluded.hlc
    `,
    params: [
      row.id,
      row.kind,
      row.label,
      row.metadata ? JSON.stringify(row.metadata) : null,
      row.cursor ? JSON.stringify(row.cursor) : null,
      row.created_at,
      row.updated_at,
      row.hlc,
    ],
  };
}

export function buildDeleteImportSourceRowSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM import_sources WHERE id = ?', params: [id] };
}

const IMPORTED_HIGHLIGHT_COLUMNS = [
  'id', 'record_id', 'import_source_id', 'batch_id', 'external_key', 'dedupe_key', 'kind',
  'quote', 'note', 'location', 'location_start', 'location_end', 'page', 'chapter', 'color',
  'source_created_at', 'source_updated_at', 'provenance_json', 'alignment_json',
  'materialized_annotation_ids_json', 'pinned_placement', 'user_edited_fields_json',
  'source_removed_at', 'created_at', 'updated_at', 'hlc',
] as const;

export function mapRowToImportedHighlight(row: Record<string, unknown>): StoredImportedHighlight {
  return {
    id: String(row.id),
    record_id: String(row.record_id),
    import_source_id: nullableString(row.import_source_id),
    batch_id: nullableString(row.batch_id),
    external_key: nullableString(row.external_key),
    dedupe_key: String(row.dedupe_key ?? ''),
    kind: String(row.kind ?? 'highlight'),
    quote: nullableString(row.quote),
    note: nullableString(row.note),
    location: nullableString(row.location),
    location_start: row.location_start == null ? null : Number(row.location_start),
    location_end: row.location_end == null ? null : Number(row.location_end),
    page: nullableString(row.page),
    chapter: nullableString(row.chapter),
    color: nullableString(row.color),
    source_created_at: nullableString(row.source_created_at),
    source_updated_at: nullableString(row.source_updated_at),
    provenance: parseJsonObject<Record<string, unknown>>(row.provenance_json),
    alignment: parseJsonObject<ImportedHighlightAlignment>(row.alignment_json),
    materialized_annotation_ids: parseJsonStringArray(row.materialized_annotation_ids_json),
    pinned_placement: Number(row.pinned_placement ?? 0) === 1,
    user_edited_fields: parseJsonStringArray(row.user_edited_fields_json),
    source_removed_at: row.source_removed_at == null ? null : Number(row.source_removed_at),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    hlc: nullableString(row.hlc),
  };
}

export function buildGetImportedHighlightSql(id: string): SqlQuery {
  return {
    sql: `SELECT ${IMPORTED_HIGHLIGHT_COLUMNS.join(', ')} FROM imported_highlights WHERE id = ?`,
    params: [id],
  };
}

export function buildFindImportedHighlightByDedupeSql(recordId: string, dedupeKey: string): SqlQuery {
  return {
    sql: `SELECT ${IMPORTED_HIGHLIGHT_COLUMNS.join(', ')}
          FROM imported_highlights WHERE record_id = ? AND dedupe_key = ? LIMIT 1`,
    params: [recordId, dedupeKey],
  };
}

export function buildListImportedHighlightsSql(recordId: string): SqlQuery {
  return {
    sql: `
      SELECT ${IMPORTED_HIGHLIGHT_COLUMNS.join(', ')}
      FROM imported_highlights
      WHERE record_id = ?
      ORDER BY chapter COLLATE NOCASE ASC,
               (location_start IS NULL) ASC, location_start ASC,
               (source_created_at IS NULL) ASC, source_created_at ASC,
               (page IS NULL) ASC, page ASC,
               id ASC
    `,
    params: [recordId],
  };
}

export function buildUpsertImportedHighlightRowSql(row: StoredImportedHighlight): SqlQuery {
  return {
    sql: `
      INSERT INTO imported_highlights (${IMPORTED_HIGHLIGHT_COLUMNS.join(', ')})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        record_id = excluded.record_id,
        import_source_id = excluded.import_source_id,
        batch_id = excluded.batch_id,
        external_key = excluded.external_key,
        dedupe_key = excluded.dedupe_key,
        kind = excluded.kind,
        quote = excluded.quote,
        note = excluded.note,
        location = excluded.location,
        location_start = excluded.location_start,
        location_end = excluded.location_end,
        page = excluded.page,
        chapter = excluded.chapter,
        color = excluded.color,
        source_created_at = excluded.source_created_at,
        source_updated_at = excluded.source_updated_at,
        provenance_json = excluded.provenance_json,
        alignment_json = excluded.alignment_json,
        materialized_annotation_ids_json = excluded.materialized_annotation_ids_json,
        pinned_placement = excluded.pinned_placement,
        user_edited_fields_json = excluded.user_edited_fields_json,
        source_removed_at = excluded.source_removed_at,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        hlc = excluded.hlc
    `,
    params: [
      row.id,
      row.record_id,
      row.import_source_id,
      row.batch_id,
      row.external_key,
      row.dedupe_key,
      row.kind,
      row.quote,
      row.note,
      row.location,
      row.location_start,
      row.location_end,
      row.page,
      row.chapter,
      row.color,
      row.source_created_at,
      row.source_updated_at,
      row.provenance ? JSON.stringify(row.provenance) : null,
      row.alignment ? JSON.stringify(row.alignment) : null,
      JSON.stringify(row.materialized_annotation_ids),
      row.pinned_placement ? 1 : 0,
      JSON.stringify(row.user_edited_fields),
      row.source_removed_at,
      row.created_at,
      row.updated_at,
      row.hlc,
    ],
  };
}

export function buildDeleteImportedHighlightRowSql(id: string): SqlQuery {
  return { sql: 'DELETE FROM imported_highlights WHERE id = ?', params: [id] };
}

/** Document purge only: materializations went with the document; forget the links. */
export function buildClearImportedHighlightMaterializationsSql(
  recordId: string,
  now: number,
  hlc: string
): SqlQuery {
  return {
    sql: `UPDATE imported_highlights
          SET materialized_annotation_ids_json = '[]', pinned_placement = 0, updated_at = ?, hlc = ?
          WHERE record_id = ?`,
    params: [now, hlc, recordId],
  };
}

export function mapRowToImportBatch(row: Record<string, unknown>): StoredImportBatch {
  const hasSnapshot =
    Number(row.has_undo_snapshot ?? 0) === 1 ||
    (typeof row.undo_snapshot_json === 'string' && row.undo_snapshot_json.length > 0);
  let snapshot: ReadingImportUndoSnapshot | null = null;
  if (hasSnapshot) {
    try {
      snapshot = JSON.parse(String(row.undo_snapshot_json)) as ReadingImportUndoSnapshot;
    } catch {
      snapshot = null;
    }
  }
  return {
    id: String(row.id),
    source_id: nullableString(row.source_id),
    created_at: Number(row.created_at ?? 0),
    undone_at: row.undone_at == null ? null : Number(row.undone_at),
    summary: parseJsonObject<ImportBatchSummary>(row.summary_json),
    has_undo_snapshot: hasSnapshot,
    undo_snapshot: snapshot,
  };
}

export function buildGetImportBatchSql(id: string, includeSnapshot = true): SqlQuery {
  const snapshotCol = includeSnapshot ? 'undo_snapshot_json' : 'NULL AS undo_snapshot_json';
  return {
    sql: `SELECT id, source_id, created_at, undone_at, summary_json, ${snapshotCol}
          FROM import_batches WHERE id = ?`,
    params: [id],
  };
}

export function buildListImportBatchesSql(sourceId?: string): SqlQuery {
  if (sourceId) {
    return {
      sql: `SELECT id, source_id, created_at, undone_at, summary_json,
                   (undo_snapshot_json IS NOT NULL) AS has_undo_snapshot,
                   NULL AS undo_snapshot_json
            FROM import_batches WHERE source_id = ?
            ORDER BY created_at DESC, id ASC`,
      params: [sourceId],
    };
  }
  return {
    sql: `SELECT id, source_id, created_at, undone_at, summary_json,
                 (undo_snapshot_json IS NOT NULL) AS has_undo_snapshot,
                 NULL AS undo_snapshot_json
          FROM import_batches
          ORDER BY created_at DESC, id ASC`,
    params: [],
  };
}

export function buildInsertImportBatchSql(batch: {
  id: string;
  source_id: string | null;
  created_at: number;
  summary: ImportBatchSummary | null;
  undo_snapshot: ReadingImportUndoSnapshot;
}): SqlQuery {
  return {
    sql: `INSERT INTO import_batches (id, source_id, created_at, undone_at, summary_json, undo_snapshot_json)
          VALUES (?, ?, ?, NULL, ?, ?)`,
    params: [
      batch.id,
      batch.source_id,
      batch.created_at,
      batch.summary ? JSON.stringify(batch.summary) : null,
      JSON.stringify(batch.undo_snapshot),
    ],
  };
}

export function buildMarkImportBatchUndoneSql(id: string, now: number): SqlQuery {
  return {
    sql: 'UPDATE import_batches SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
    params: [now, id],
  };
}
