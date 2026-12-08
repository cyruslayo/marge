import type {
  ChapterHotspot,
  DocumentMetaFieldsInput,
  DocumentMetaInput,
  GetChapterHotspotsInput,
  GetUpcomingVoicePrefetchInput,
  CountHiddenAnnotationsInput,
  CountVisibleByDocInput,
  GetBookNotebookInput,
  GetVisibleAnnotationsInput,
  ListAllNotesInput,
  NotebookAnnotation,
  MarkAudioCachedInput,
  SaveAnnotationInput,
  StoredDocumentWithProgress,
  StoredReadingPosition,
  UpdateProgressInput,
  UpdateReadingStatsInput,
  VisibleAnnotation,
  VoicePrefetchItem,
} from './rpcTypes';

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
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotations_anchor
  ON annotations(doc_hash, group_id, block_index, end_offset);

CREATE TABLE IF NOT EXISTS local_resolved_anchors (
  annotation_id TEXT PRIMARY KEY,
  local_doc_hash TEXT NOT NULL,
  local_block_index INTEGER NOT NULL,
  local_start_offset INTEGER NOT NULL,
  local_end_offset INTEGER NOT NULL,
  resolution_status TEXT CHECK(resolution_status IN ('exact', 'fuzzy', 'orphaned'))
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
  last_opened_at INTEGER
);
`;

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
        title = excluded.title,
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

/** Writes only the EPUB facts. The progress columns are left alone. */
export function buildUpsertDocumentMetaSql(input: DocumentMetaFieldsInput): SqlQuery {
  return {
    sql: `
      INSERT INTO document_meta (cts_hash, author, language, cover_asset_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cts_hash) DO UPDATE SET
        author = excluded.author,
        language = excluded.language,
        cover_asset_id = excluded.cover_asset_id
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
  return {
    sql: `
      INSERT OR REPLACE INTO annotations (
        id, doc_hash, group_id, author_id, type,
        source_cts_hash, block_index, start_offset, end_offset, relative_progress,
        exact, prefix, suffix,
        body_text, audio_opfs_path, audio_remote_url, waveform_peaks,
        sync_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    params: [
      input.id,
      input.doc_hash,
      input.group_id,
      input.author_id,
      input.type,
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
    ],
  };
}

export function buildUpsertResolvedAnchorSql(input: SaveAnnotationInput): SqlQuery {
  const localDocHash = input.local_doc_hash ?? input.doc_hash;
  const localBlockIndex = input.local_block_index ?? input.anchor.block_index;
  const localStartOffset = input.local_start_offset ?? input.anchor.start_offset;
  const localEndOffset = input.local_end_offset ?? input.anchor.end_offset;
  const status = input.resolution_status ?? 'exact';

  return {
    sql: `
      INSERT INTO local_resolved_anchors (
        annotation_id, local_doc_hash, local_block_index, local_start_offset, local_end_offset, resolution_status
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(annotation_id) DO UPDATE SET
        local_doc_hash = excluded.local_doc_hash,
        local_block_index = excluded.local_block_index,
        local_start_offset = excluded.local_start_offset,
        local_end_offset = excluded.local_end_offset,
        resolution_status = excluded.resolution_status
    `,
    params: [
      input.id,
      localDocHash,
      localBlockIndex,
      localStartOffset,
      localEndOffset,
      status,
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

/** The per-book high-water test: a note is "read past" once the reader has reached its end. */
const READ_PAST_SQL = `(
  lra.local_block_index < COALESCE(rp.high_water_block, 0)
  OR (
    lra.local_block_index = COALESCE(rp.high_water_block, 0)
    AND lra.local_end_offset <= COALESCE(rp.high_water_offset, 0)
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
  return {
    sql: `(a.author_id IN (${viewers.sql}) OR ? = 1 OR ${READ_PAST_SQL})`,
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
        lra.local_doc_hash,
        lra.local_block_index,
        lra.local_start_offset,
        lra.local_end_offset,
        lra.resolution_status`;

export function buildVisibleAnnotationsSql(input: GetVisibleAnnotationsInput): SqlQuery {
  const shield = buildShieldPredicate([input.current_user_id], Boolean(input.debrief_mode));
  return {
    sql: `
      SELECT ${VISIBLE_NOTE_COLUMNS}
      ${RESOLVED_NOTE_FROM}
      WHERE lra.local_doc_hash = ?
        AND a.group_id = ?
        AND lra.local_block_index BETWEEN ? AND ?
        AND ${NOT_TOMBSTONED_NOTE}
        AND ${shield.sql}
      ORDER BY lra.local_block_index ASC, lra.local_start_offset ASC, a.created_at ASC
    `,
    params: [
      input.local_doc_hash,
      input.group_id,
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
        AND lra.local_block_index >= COALESCE(rp.high_water_block, 0)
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

export function mapRowToVisibleAnnotation(row: Record<string, unknown>): VisibleAnnotation {
  let waveformPeaks: Uint8Array | undefined;
  if (row.waveform_peaks instanceof Uint8Array) {
    waveformPeaks = row.waveform_peaks;
  } else if (ArrayBuffer.isView(row.waveform_peaks)) {
    const view = row.waveform_peaks as ArrayBufferView;
    waveformPeaks = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }

  return {
    id: String(row.id),
    doc_hash: String(row.doc_hash),
    group_id: String(row.group_id),
    author_id: String(row.author_id),
    type: row.type as VisibleAnnotation['type'],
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
