-- The device database as shipped before library sync, for upgrade tests.
CREATE TABLE documents (
  cts_hash TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  opfs_cts_path TEXT NOT NULL,
  total_blocks INTEGER NOT NULL,
  shingle_signature TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE reading_progress (
  cts_hash TEXT PRIMARY KEY,
  high_water_block INTEGER NOT NULL DEFAULT 0,
  high_water_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE reading_position (
  cts_hash TEXT PRIMARY KEY,
  chapter_index INTEGER NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_ratio REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE annotations (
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

CREATE INDEX idx_annotations_anchor
  ON annotations(doc_hash, group_id, block_index, end_offset);

CREATE TABLE bookmarks (
  id TEXT PRIMARY KEY,
  cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  chapter_index INTEGER NOT NULL,
  chapter_title TEXT,
  snippet TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_bookmarks_doc
  ON bookmarks(cts_hash, block_index);

CREATE UNIQUE INDEX idx_bookmarks_doc_block
  ON bookmarks(cts_hash, block_index);

CREATE TABLE shelves (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE book_shelves (
  shelf_id TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (shelf_id, cts_hash)
);

CREATE INDEX idx_book_shelves_cts
  ON book_shelves(cts_hash);

CREATE TABLE local_resolved_anchors (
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

CREATE INDEX idx_resolved_anchors_lookup
  ON local_resolved_anchors(local_doc_hash, local_block_index, local_end_offset);

CREATE TABLE deleted_annotations (
  annotation_id TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE deleted_documents (
  cts_hash TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE sample_books (
  sample_id TEXT PRIMARY KEY,
  cts_hash TEXT NOT NULL
);

CREATE TABLE document_meta (
  cts_hash TEXT PRIMARY KEY,
  author TEXT,
  language TEXT,
  cover_asset_id TEXT,
  progress_pct REAL,
  finished_at INTEGER,
  last_opened_at INTEGER
);

CREATE TABLE sync_outbox (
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

CREATE INDEX idx_sync_outbox_due
  ON sync_outbox(group_id, next_retry_at, created_at);

CREATE TABLE sync_cursors (
  group_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE blocks_fts USING fts5(
  cts_hash UNINDEXED,
  block_index UNINDEXED,
  chapter_index UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE notes_fts USING fts5(
  annotation_id UNINDEXED,
  local_doc_hash UNINDEXED,
  text,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE reading_telemetry (
  cts_hash TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  dwell_ms INTEGER NOT NULL DEFAULT 0,
  reread_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (cts_hash, block_index)
);

CREATE TABLE reading_daily_log (
  day_key TEXT PRIMARY KEY,
  seconds_read INTEGER NOT NULL DEFAULT 0,
  blocks_read INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE group_keys (
  group_id TEXT PRIMARY KEY,
  key_b64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE annotation_reactions (
  annotation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  active INTEGER NOT NULL,
  hlc TEXT NOT NULL,
  PRIMARY KEY (annotation_id, user_id, emoji)
);

CREATE TABLE device_identity (
  id TEXT PRIMARY KEY,
  public_jwk TEXT NOT NULL,
  private_jwk TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE passage_links (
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

CREATE INDEX idx_passage_links_from ON passage_links(from_doc_hash, from_block_index);

CREATE INDEX idx_passage_links_to ON passage_links(to_doc_hash, to_block_index);

CREATE TABLE vault_config (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  key_b64 TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE reading_records (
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

CREATE UNIQUE INDEX idx_reading_records_linked_doc
  ON reading_records(linked_doc_hash)
  WHERE linked_doc_hash IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX idx_reading_records_deleted
  ON reading_records(deleted_at, updated_at DESC);

CREATE INDEX idx_reading_records_source
  ON reading_records(import_source_id);

CREATE TABLE import_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT,
  metadata_json TEXT,
  cursor_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  hlc TEXT
);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  source_id TEXT,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  summary_json TEXT,
  undo_snapshot_json TEXT
);

CREATE INDEX idx_import_batches_source
  ON import_batches(source_id, created_at DESC);

CREATE TABLE imported_highlights (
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

CREATE INDEX idx_imported_highlights_record
  ON imported_highlights(record_id, chapter, location_start, id);

CREATE UNIQUE INDEX idx_imported_highlights_dedupe
  ON imported_highlights(record_id, dedupe_key);

CREATE INDEX idx_imported_highlights_batch
  ON imported_highlights(batch_id);

CREATE INDEX idx_imported_highlights_external
  ON imported_highlights(import_source_id, external_key)
  WHERE external_key IS NOT NULL;

CREATE INDEX idx_sync_outbox_enqueue_seq ON sync_outbox(group_id, enqueue_seq);

PRAGMA user_version = 9;
