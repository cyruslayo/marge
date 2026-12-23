import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  PERSONAL_GROUP_ID,
  type CommitReadingImportInput,
  type ImportedHighlightInput,
  type SaveAnnotationInput,
  type StorageRpcMap,
} from './rpcTypes';
import {
  buildClearImportedHighlightMaterializationsSql,
  buildClearReadingRecordLinkSql,
  buildDeleteAnnotationSql,
  buildDeleteDocumentSql,
  buildGetPositionSql,
  buildListReadingRecordsSql,
  buildPurgeAnnotationSql,
  buildPurgeDocumentSqls,
  buildSaveAnnotationSql,
  buildSavePositionSql,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  buildBookNotebookSql,
  buildVisibleAnnotationsSql,
  CURRENT_SCHEMA_VERSION,
  mapRowToImportedHighlight,
  mapRowToStoredReadingRecord,
  mapRowToVisibleAnnotation,
  runSchemaMigrations,
  SCHEMA_MIGRATION_SQL,
} from './storageSchema';
import {
  commitReadingImport,
  deleteReadingRecord,
  getImportBatch,
  getReadingRecordByDocumentHash,
  getStoredReadingRecord,
  linkReadingRecordToDocument,
  listImportBatches,
  listImportedHighlights,
  listImportSources,
  listReadingRecords,
  restoreReadingRecord,
  undoReadingImport,
  unlinkReadingRecordFromDocument,
  upsertImportedHighlight,
  upsertReadingRecord,
  type ReadingImportDb,
} from './readingImportStorage';
import { createStorageClient, WorkerRpcClient, type WorkerLike } from './workerClient';
import type { RpcResponse } from './rpcTypes';

/** The same exec-shape adapter storage.test.ts uses for node:sqlite migrations. */
function migrate(db: DatabaseSync): void {
  runSchemaMigrations({
    exec(arg: unknown) {
      if (typeof arg === 'string') {
        db.exec(arg);
        return db;
      }
      const opts = arg as { sql: string; bind?: unknown[]; returnValue?: string };
      const stmt = db.prepare(opts.sql);
      const params = (opts.bind ?? []) as never[];
      if (opts.returnValue === 'resultRows') return stmt.all(...params);
      stmt.run(...params);
      return db;
    },
  });
}

function engineDb(db: DatabaseSync): ReadingImportDb {
  return {
    query: (sql, params = []) =>
      db.prepare(sql).all(...params) as unknown as Record<string, unknown>[],
    run: (sql, params = []) => {
      db.prepare(sql).run(...params);
    },
    transaction: (fn) => {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function setup() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  return { db, engine: engineDb(db) };
}

function seedDocument(db: DatabaseSync, hash: string, title: string, now = 1000): void {
  const q = buildUpsertDocumentSql(
    {
      cts_hash: hash,
      title,
      opfs_cts_path: `/docs/${hash}.cts.json`,
      total_blocks: 50,
      shingle_signature: [1, 2, 3],
    },
    now
  );
  db.prepare(q.sql).run(...q.params);
}

function makeProjection(
  id: string,
  docHash: string,
  overrides: Partial<SaveAnnotationInput> = {}
): SaveAnnotationInput {
  return {
    id,
    doc_hash: docHash,
    group_id: PERSONAL_GROUP_ID,
    author_id: 'reader-1',
    type: 'highlight',
    highlight_color: 'amber',
    anchor: {
      source_cts_hash: docHash,
      block_index: 3,
      start_offset: 0,
      end_offset: 5,
      relative_progress: 0.1,
      exact: 'hello',
      prefix: '',
      suffix: '',
    },
    body_text: 'margin note',
    created_at: 1000,
    updated_at: 1000,
    hlc: `hlc-${id}`,
    ...overrides,
  };
}

function placedAlignment() {
  return {
    status: 'placed' as const,
    method: 'exact' as const,
    confidence: 1,
    segments: [
      { block_index: 3, start_offset: 0, end_offset: 5, text: 'hello', method: 'exact' as const, confidence: 1 },
    ],
  };
}

function fullBatch(overrides: Partial<CommitReadingImportInput> = {}): CommitReadingImportInput {
  return {
    batch_id: 'batch-1',
    source: { id: 'src-kindle', kind: 'kindle-clippings', label: 'Kindle' },
    reading_records: [
      {
        id: 'rec-1',
        title: 'Companion Book',
        author: 'An Author',
        identifiers: { asin: 'B001' },
        linked_doc_hash: 'doc-1',
        source_progress: { progress: 0.4, location: 'Location 120' },
      },
    ],
    imported_highlights: [
      {
        id: 'hl-1',
        record_id: 'rec-1',
        dedupe_key: 'kindle-clippings:fp:aaa',
        kind: 'highlight',
        quote: 'hello',
        note: 'margin note',
        color: 'yellow',
        alignment: placedAlignment(),
        materialized_annotation_ids: ['ann-1'],
      },
      {
        id: 'hl-2',
        record_id: 'rec-1',
        dedupe_key: 'kindle-clippings:fp:bbb',
        kind: 'highlight',
        quote: 'unplaced quote',
        alignment: { status: 'quote_only', method: 'none', confidence: 0, segments: [] },
        materialized_annotation_ids: [],
      },
    ],
    annotation_projections: [makeProjection('ann-1', 'doc-1')],
    ...overrides,
  };
}

function countRows(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

describe('reading-import schema (v8)', () => {
  it('migrates a fresh database to the current version with the new tables/indexes, idempotently', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    migrate(db); // second run is a no-op

    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(CURRENT_SCHEMA_VERSION);
    expect(CURRENT_SCHEMA_VERSION).toBe(10);

    const objects = db
      .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const names = new Set(objects.map((o) => o.name));
    for (const expected of [
      'reading_records',
      'import_sources',
      'import_batches',
      'imported_highlights',
      'idx_reading_records_linked_doc',
      'idx_imported_highlights_record',
      'idx_imported_highlights_dedupe',
      'idx_imported_highlights_batch',
      'idx_import_batches_source',
    ]) {
      expect(names.has(expected), expected).toBe(true);
    }
  });

  it('upgrades a v7-shaped database additively, preserving existing rows', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE documents (
        cts_hash TEXT PRIMARY KEY, title TEXT NOT NULL, opfs_cts_path TEXT NOT NULL,
        total_blocks INTEGER NOT NULL, shingle_signature TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      INSERT INTO documents VALUES ('doc-old', 'Old Book', '/docs/x.json', 3, '[]', 42);
      PRAGMA user_version = 7;
    `);
    migrate(db);
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(version.user_version).toBe(10);
    const rows = db.prepare('SELECT title FROM documents').all() as Array<{ title: string }>;
    expect(rows).toEqual([{ title: 'Old Book' }]);
    expect(countRows(db, 'reading_records')).toBe(0);
    expect(countRows(db, 'imported_highlights')).toBe(0);
  });

  it('the migration SQL parses standalone and list builders prepare against it', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    db.exec(SCHEMA_MIGRATION_SQL);
    const q = buildListReadingRecordsSql(false);
    expect(db.prepare(q.sql).all(...q.params)).toEqual([]);
  });
});

describe('reading records CRUD & linking', () => {
  it('round-trips a record with patch semantics and linked-document info', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');

    const created = upsertReadingRecord(
      engine,
      {
        id: 'rec-1',
        title: 'Companion Book',
        author: 'An Author',
        identifiers: { asin: 'B001' },
        linked_doc_hash: 'doc-1',
        source_progress: { progress: 0.25 },
      },
      1000
    );
    expect(created.status).toBe('reading');
    expect(created.highlight_count).toBe(0);
    expect(created.linked_document_title).toBe('Linked Title');
    expect(created.linked_document_available).toBe(true);
    expect(created.source_progress).toEqual({ progress: 0.25 });

    // Patch: title only; everything else survives. Explicit null clears author.
    const patched = upsertReadingRecord(engine, { id: 'rec-1', title: 'Renamed', author: null }, 2000);
    expect(patched.title).toBe('Renamed');
    expect(patched.author).toBeNull();
    expect(patched.identifiers).toEqual({ asin: 'B001' });
    expect(patched.linked_doc_hash).toBe('doc-1');
    expect(patched.updated_at).toBe(2000);
    expect(patched.created_at).toBe(1000);

    // Lookup by document hash.
    expect(getReadingRecordByDocumentHash(engine, 'doc-1')?.id).toBe('rec-1');
    expect(getReadingRecordByDocumentHash(engine, 'doc-nope')).toBeNull();

    // Soft-delete the document: link retained, availability flips.
    const delDoc = buildDeleteDocumentSql('doc-1', 3000);
    db.prepare(delDoc.sql).run(...delDoc.params);
    const afterDocDelete = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(afterDocDelete.linked_doc_hash).toBe('doc-1');
    expect(afterDocDelete.linked_document_available).toBe(false);
    expect(afterDocDelete.linked_document_title).toBe('Linked Title');
  });

  it('enforces one active record per linked document, at engine and SQL level', () => {
    const { db, engine } = setup();
    upsertReadingRecord(engine, { id: 'rec-1', title: 'One', linked_doc_hash: 'doc-1' }, 1000);
    expect(() =>
      upsertReadingRecord(engine, { id: 'rec-2', title: 'Two', linked_doc_hash: 'doc-1' }, 1000)
    ).toThrow(/already linked/);
    expect(() =>
      linkReadingRecordToDocument(engine, 'rec-2', 'doc-1', 1000)
    ).toThrow(/not found/);

    upsertReadingRecord(engine, { id: 'rec-2', title: 'Two' }, 1000);
    expect(() => linkReadingRecordToDocument(engine, 'rec-2', 'doc-1', 1000)).toThrow(/already linked/);

    // The partial unique index itself rejects a second active link.
    expect(() =>
      db
        .prepare(
          `INSERT INTO reading_records (id, title, status, created_at, updated_at, linked_doc_hash)
           VALUES ('rec-3', 'Three', 'reading', 1, 1, 'doc-1')`
        )
        .run()
    ).toThrow(/UNIQUE/);

    // Unlinking frees the document; soft-deleting the owner frees it too.
    unlinkReadingRecordFromDocument(engine, 'rec-1', 2000);
    const linked = linkReadingRecordToDocument(engine, 'rec-2', 'doc-1', 3000);
    expect(linked.linked_doc_hash).toBe('doc-1');
    deleteReadingRecord(engine, 'rec-2', 4000);
    expect(getReadingRecordByDocumentHash(engine, 'doc-1')).toBeNull();
    const relinked = linkReadingRecordToDocument(engine, 'rec-1', 'doc-1', 5000);
    expect(relinked.linked_doc_hash).toBe('doc-1');
  });

  it('soft-deletes and restores records; deleted records do not leak into lists', () => {
    const { engine } = setup();
    upsertReadingRecord(engine, { id: 'rec-1', title: 'Gone Soon' }, 1000);
    expect(deleteReadingRecord(engine, 'rec-1', 2000)).toEqual({ ok: true, deleted: true });
    // Idempotent second delete.
    expect(deleteReadingRecord(engine, 'rec-1', 3000)).toEqual({ ok: true, deleted: true });
    expect(deleteReadingRecord(engine, 'rec-missing', 3000)).toEqual({ ok: true, deleted: false });

    expect(listReadingRecords(engine)).toEqual([]);
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })).toBeNull();
    const withDeleted = listReadingRecords(engine, { include_deleted: true });
    expect(withDeleted).toHaveLength(1);
    expect(withDeleted[0].deleted_at).toBe(2000);

    const restored = restoreReadingRecord(engine, 'rec-1', 4000)!;
    expect(restored.deleted_at).toBeNull();
    expect(listReadingRecords(engine)).toHaveLength(1);
    expect(restoreReadingRecord(engine, 'rec-missing', 4000)).toBeNull();
  });

  it('rejects a record insert without a title', () => {
    const { engine } = setup();
    expect(() => upsertReadingRecord(engine, { id: 'rec-x' }, 1000)).toThrow(/requires a title/);
  });
});

describe('commitReadingImport', () => {
  it('commits a full batch atomically: placed + unplaced highlights, personal projection visible in Notebook queries', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    // Reader has read past the projection so the Spoiler Shield passes.
    db.prepare(
      'INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at) VALUES (?, ?, ?, ?)'
    ).run('doc-1', 99, 99, 1000);

    const result = commitReadingImport(engine, fullBatch(), 1000);
    expect(result).toEqual({
      batch_id: 'batch-1',
      duplicate: false,
      import_source_id: 'src-kindle',
      reading_records_upserted: 1,
      imported_highlights_upserted: 2,
      annotations_materialized: 1,
      highlights_placed: 1,
    });

    const highlights = listImportedHighlights(engine, 'rec-1');
    expect(highlights.map((h) => h.id)).toEqual(['hl-1', 'hl-2']);
    expect(highlights[0].materialized_annotation_ids).toEqual(['ann-1']);
    expect(highlights[0].alignment?.status).toBe('placed');
    expect(highlights[0].batch_id).toBe('batch-1');
    expect(highlights[1].alignment?.status).toBe('quote_only');

    const stored = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(stored.highlight_count).toBe(2);
    expect(stored.placed_highlight_count).toBe(1);

    // The projection is an ordinary personal annotation: Notebook + visible queries see it.
    const visibleQ = buildVisibleAnnotationsSql({
      local_doc_hash: 'doc-1',
      group_id: PERSONAL_GROUP_ID,
      current_user_id: 'reader-1',
      start_block: 0,
      end_block: 99,
    });
    const visible = (db.prepare(visibleQ.sql).all(...visibleQ.params) as Array<Record<string, unknown>>).map(
      mapRowToVisibleAnnotation
    );
    expect(visible.map((a) => a.id)).toEqual(['ann-1']);
    expect(visible[0].group_id).toBe(PERSONAL_GROUP_ID);

    const notebookQ = buildBookNotebookSql({ local_doc_hash: 'doc-1', viewer_ids: ['reader-1'] });
    const notebook = (db.prepare(notebookQ.sql).all(...notebookQ.params) as Array<Record<string, unknown>>).map(
      mapRowToVisibleAnnotation
    );
    expect(notebook.map((a) => a.id)).toEqual(['ann-1']);

    expect(listImportSources(engine)).toMatchObject([{ id: 'src-kindle', kind: 'kindle-clippings' }]);
    const batches = listImportBatches(engine);
    expect(batches).toHaveLength(1);
    expect(batches[0].has_undo_snapshot).toBe(true);
    expect(batches[0].undo_snapshot).toBeNull(); // lists omit the snapshot payload
    expect(getImportBatch(engine, 'batch-1')?.undo_snapshot?.version).toBe(1);
  });

  it('is idempotent for a duplicate batch id, and dedupes re-imports by dedupe_key', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);

    const dup = commitReadingImport(engine, fullBatch(), 2000);
    expect(dup.duplicate).toBe(true);
    expect(dup.imported_highlights_upserted).toBe(2);
    expect(countRows(db, 'imported_highlights')).toBe(2);
    expect(countRows(db, 'annotations')).toBe(1);
    expect(countRows(db, 'import_batches')).toBe(1);

    // A new batch re-importing the same dedupe_key under a different highlight id
    // updates the existing row instead of duplicating it.
    const reimport: CommitReadingImportInput = {
      batch_id: 'batch-2',
      reading_records: [],
      imported_highlights: [
        {
          id: 'hl-1-renamed',
          record_id: 'rec-1',
          dedupe_key: 'kindle-clippings:fp:aaa',
          quote: 'hello',
          note: 'updated note',
          color: 'sky',
        } as ImportedHighlightInput,
      ],
      annotation_projections: [],
    };
    const r2 = commitReadingImport(engine, reimport, 3000);
    expect(r2.imported_highlights_upserted).toBe(1);
    const highlights = listImportedHighlights(engine, 'rec-1');
    expect(highlights).toHaveLength(2);
    const updated = highlights.find((h) => h.dedupe_key === 'kindle-clippings:fp:aaa')!;
    expect(updated.id).toBe('hl-1'); // existing row id wins
    expect(updated.note).toBe('updated note');
    expect(updated.color).toBe('sky');
    // Untouched fields survive the patch-style re-import.
    expect(updated.materialized_annotation_ids).toEqual(['ann-1']);
  });

  it('never overwrites user-edited fields or pinned placements on import, but direct edits are authoritative', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);

    // Reader edits the note and pins the placement (direct upsert path).
    upsertImportedHighlight(
      engine,
      {
        id: 'hl-1',
        record_id: 'rec-1',
        note: 'my own words',
        pinned_placement: true,
        user_edited_fields: ['note'],
      },
      2000
    );

    const batch2: CommitReadingImportInput = {
      batch_id: 'batch-2',
      imported_highlights: [
        {
          id: 'hl-1',
          record_id: 'rec-1',
          dedupe_key: 'kindle-clippings:fp:aaa',
          note: 'source note',
          color: 'sky',
          alignment: { status: 'quote_only', method: 'none', confidence: 0, segments: [] },
          materialized_annotation_ids: [],
        },
      ],
    };
    commitReadingImport(engine, batch2, 3000);
    const after = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(after.note).toBe('my own words'); // overridden field preserved
    expect(after.color).toBe('sky'); // other fields still import
    expect(after.alignment?.status).toBe('placed'); // pinned placement preserved
    expect(after.materialized_annotation_ids).toEqual(['ann-1']);
    expect(after.user_edited_fields).toContain('note');
  });

  it('rolls back the whole batch on a simulated constraint failure', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');

    const bad: CommitReadingImportInput = {
      batch_id: 'batch-bad',
      source: { id: 'src-kindle', kind: 'kindle-clippings' },
      reading_records: [{ id: 'rec-1', title: 'Companion Book', linked_doc_hash: 'doc-1' }],
      imported_highlights: [
        {
          id: 'hl-1',
          record_id: 'rec-1',
          dedupe_key: 'dk-1',
          quote: 'hello',
          alignment: placedAlignment(),
          materialized_annotation_ids: ['ann-missing'],
        },
      ],
      annotation_projections: [],
    };
    expect(() => commitReadingImport(engine, bad, 1000)).toThrow(/was not provided/);
    expect(countRows(db, 'reading_records')).toBe(0);
    expect(countRows(db, 'imported_highlights')).toBe(0);
    expect(countRows(db, 'import_sources')).toBe(0);
    expect(countRows(db, 'import_batches')).toBe(0);

    // A non-personal projection is likewise rejected atomically.
    const badGroup = fullBatch({
      annotation_projections: [makeProjection('ann-1', 'doc-1', { group_id: 'some-circle' })],
    });
    expect(() => commitReadingImport(engine, badGroup, 1000)).toThrow(/personal group/);
    expect(countRows(db, 'reading_records')).toBe(0);

    // An unreferenced projection is rejected too.
    const orphan = fullBatch({
      annotation_projections: [
        makeProjection('ann-1', 'doc-1'),
        makeProjection('ann-orphan', 'doc-1'),
      ],
    });
    expect(() => commitReadingImport(engine, orphan, 1000)).toThrow(/not referenced/);
    expect(countRows(db, 'imported_highlights')).toBe(0);
  });

  it('import re-apply leaves an existing annotation untouched (first writer wins), and undo protects it via the surviving highlight', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    const original = db.prepare('SELECT body_text, hlc, block_index FROM annotations WHERE id = ?').get('ann-1') as {
      body_text: string;
      hlc: string | null;
      block_index: number;
    };

    // Re-import the same projection id with different body/block: the stored
    // row must not change at all, and nothing is newly materialized.
    const changed = makeProjection('ann-1', 'doc-1', {
      body_text: 'changed body',
      anchor: {
        source_cts_hash: 'doc-1',
        block_index: 9,
        start_offset: 0,
        end_offset: 5,
        relative_progress: 0.5,
        exact: 'hello',
        prefix: '',
        suffix: '',
      },
    });
    const result = commitReadingImport(
      engine,
      {
        batch_id: 'batch-2',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            alignment: placedAlignment(),
            materialized_annotation_ids: ['ann-1'],
          },
        ],
        annotation_projections: [changed],
      },
      2000
    );
    expect(result.annotations_materialized).toBe(0);
    expect(
      db.prepare('SELECT body_text, hlc, block_index FROM annotations WHERE id = ?').get('ann-1')
    ).toEqual(original);

    // Undoing the FIRST batch: hl-1 was re-touched by batch-2 (fresh stamp),
    // so it conflicts and survives pointing at ann-1; ann-1 is therefore
    // protected (referenced_by_highlight), not deleted, with its original body.
    const undone = undoReadingImport(engine, 'batch-1', 3000);
    expect(undone.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'modified_after_batch',
    });
    expect(undone.conflicts).toContainEqual({
      entity: 'annotation',
      id: 'ann-1',
      reason: 'referenced_by_highlight',
    });
    expect(
      db.prepare('SELECT body_text, hlc, block_index FROM annotations WHERE id = ?').get('ann-1')
    ).toEqual(original);
  });
  it('never touches in-app reading position/progress tables (source_progress stays separate)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    const posQ = buildSavePositionSql(
      { cts_hash: 'doc-1', chapter_index: 2, block_index: 7, chapter_ratio: 0.5 },
      1000
    );
    db.prepare(posQ.sql).run(...posQ.params);
    db.prepare(
      'INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at) VALUES (?, ?, ?, ?)'
    ).run('doc-1', 7, 10, 1000);
    const posQ2 = buildGetPositionSql('doc-1');
    const beforePos = db.prepare(posQ2.sql).all(...posQ2.params) as unknown[];
    const beforeProg = db.prepare('SELECT * FROM reading_progress').all() as unknown[];

    commitReadingImport(engine, fullBatch(), 2000);
    upsertReadingRecord(
      engine,
      { id: 'rec-1', source_progress: { progress: 0.9, location: 'Location 900' } },
      3000
    );

    expect(db.prepare(posQ2.sql).all(...posQ2.params) as unknown[]).toEqual(beforePos);
    expect(db.prepare('SELECT * FROM reading_progress').all() as unknown[]).toEqual(beforeProg);
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.source_progress).toEqual({
      progress: 0.9,
      location: 'Location 900',
    });
  });
});

describe('undoReadingImport', () => {
  it('restores the exact pre-batch state when nothing was edited afterwards, and is idempotent', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    upsertReadingRecord(engine, { id: 'rec-1', title: 'Before Batch', linked_doc_hash: 'doc-1' }, 500);
    upsertImportedHighlight(
      engine,
      { id: 'hl-0', record_id: 'rec-1', dedupe_key: 'dk-0', quote: 'old quote', note: 'old note' },
      500
    );
    const preRecord = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    const preHighlights = listImportedHighlights(engine, 'rec-1');

    commitReadingImport(
      engine,
      fullBatch({
        reading_records: [
          { id: 'rec-1', title: 'After Batch', linked_doc_hash: 'doc-1', source_progress: { progress: 0.4 } },
        ],
        imported_highlights: [
          ...(fullBatch().imported_highlights ?? []),
          {
            id: 'hl-0',
            record_id: 'rec-1',
            dedupe_key: 'dk-0',
            quote: 'old quote',
            note: 'new note from batch',
            color: 'rose',
          },
        ],
      }),
      1000
    );
    // Import mode preserves the reader's title but may update source_progress.
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.title).toBe('Before Batch');
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.source_progress).toEqual({ progress: 0.4 });
    expect(countRows(db, 'annotations')).toBe(1);

    const undone = undoReadingImport(engine, 'batch-1', 2000);
    expect(undone).toMatchObject({
      batch_id: 'batch-1',
      already_undone: false,
      conflicts: [],
      restored_imported_highlights: 3,
      restored_reading_records: 1,
      restored_annotations: 1,
      restored_import_source: true,
    });
    // Exact pre-batch rows, stamps included.
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })).toEqual(preRecord);
    expect(listImportedHighlights(engine, 'rec-1')).toEqual(preHighlights);
    expect(countRows(db, 'annotations')).toBe(0);
    expect(listImportSources(engine)).toEqual([]);
    expect(getImportBatch(engine, 'batch-1')?.undone_at).toBe(2000);

    const again = undoReadingImport(engine, 'batch-1', 3000);
    expect(again).toMatchObject({ already_undone: true, conflicts: [] });
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })).toEqual(preRecord);

    // Re-committing an undone batch id is rejected; a fresh id re-imports cleanly.
    expect(() => commitReadingImport(engine, fullBatch(), 4000)).toThrow(/already undone/);
    const fresh = commitReadingImport(engine, fullBatch({ batch_id: 'batch-2' }), 5000);
    expect(fresh.duplicate).toBe(false);
    expect(listImportedHighlights(engine, 'rec-1').map((h) => h.id)).toContain('hl-1');
  });

  it('reports conflicts instead of clobbering later edits (highlight + annotation), and preserves unrelated rows', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);

    // Later reader edits: note on hl-2, and the materialized annotation body.
    upsertImportedHighlight(
      engine,
      { id: 'hl-2', record_id: 'rec-1', note: 'reader was here' },
      2000
    );
    db.prepare('UPDATE annotations SET body_text = ?, updated_at = ?, hlc = ? WHERE id = ?').run(
      'edited margin',
      2000,
      'hlc-edited',
      'ann-1'
    );
    // An unrelated personal annotation that predates everything.
    const unrelated = makeProjection('ann-unrelated', 'doc-1', { body_text: 'keep me' });
    const saveQ = buildSaveAnnotationSql(unrelated);
    db.prepare(saveQ.sql).run(...saveQ.params);
    const anchorQ = buildUpsertResolvedAnchorSql(unrelated);
    db.prepare(anchorQ.sql).run(...anchorQ.params);

    const undone = undoReadingImport(engine, 'batch-1', 3000);
    expect(undone.already_undone).toBe(false);
    expect(undone.conflicts).toEqual(
      expect.arrayContaining([
        { entity: 'imported_highlight', id: 'hl-2', reason: 'modified_after_batch' },
        { entity: 'annotation', id: 'ann-1', reason: 'modified_after_batch' },
      ])
    );
    // Later edits survive; unedited batch creations are removed.
    const highlights = listImportedHighlights(engine, 'rec-1');
    expect(highlights.map((h) => h.id)).toEqual(['hl-2']);
    expect(highlights[0].note).toBe('reader was here');
    // hl-1 was deleted, but its edited annotation stays as an ordinary personal note.
    const ann1 = db.prepare('SELECT body_text FROM annotations WHERE id = ?').get('ann-1') as
      | { body_text: string }
      | undefined;
    expect(ann1?.body_text).toBe('edited margin');
    const unrelatedRow = db.prepare('SELECT body_text FROM annotations WHERE id = ?').get('ann-unrelated') as
      | { body_text: string }
      | undefined;
    expect(unrelatedRow?.body_text).toBe('keep me');
    // The record was created by the batch and untouched afterwards — but hl-2
    // (conflict-skipped) still belongs to it, so it cannot be deleted.
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })).not.toBeNull();
    expect(undone.conflicts).toContainEqual({
      entity: 'reading_record',
      id: 'rec-1',
      reason: 'has_highlights_after_batch',
    });
  });

  it('throws for an unknown batch and leaves state unchanged', () => {
    const { engine } = setup();
    expect(() => undoReadingImport(engine, 'batch-nope', 1000)).toThrow(/Unknown import batch/);
  });
});

describe('adversarial regression fixes', () => {
  it('pinned highlight + user-edited annotation survive re-import; projection aimed at pinned placement is rejected', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);

    // Reader pins hl-1 and edits its materialized annotation by hand.
    upsertImportedHighlight(engine, { id: 'hl-1', record_id: 'rec-1', pinned_placement: true }, 1500);
    db.prepare('UPDATE annotations SET body_text = ?, hlc = ?, updated_at = ? WHERE id = ?').run(
      'USER ANNOTATION BODY',
      'user-hlc-1',
      1600,
      'ann-1'
    );

    // Re-import tries to unpin, re-place at block 9 via a fresh projection.
    const reproBatch: CommitReadingImportInput = {
      batch_id: 'batch-repro',
      imported_highlights: [
        {
          id: 'hl-1',
          record_id: 'rec-1',
          dedupe_key: 'kindle-clippings:fp:aaa',
          quote: 'hello',
          pinned_placement: false,
          alignment: {
            status: 'placed',
            method: 'exact',
            confidence: 1,
            segments: [
              { block_index: 9, start_offset: 0, end_offset: 5, text: 'hello', method: 'exact', confidence: 1 },
            ],
          },
          materialized_annotation_ids: ['ann-2'],
        },
      ],
      annotation_projections: [
        makeProjection('ann-2', 'doc-1', {
          body_text: 'imported body',
          anchor: {
            source_cts_hash: 'doc-1',
            block_index: 9,
            start_offset: 0,
            end_offset: 5,
            relative_progress: 0.9,
            exact: 'hello',
            prefix: '',
            suffix: '',
          },
        }),
      ],
    };
    expect(() => commitReadingImport(engine, reproBatch, 2000)).toThrow(/pinned/);

    const ann1 = db.prepare('SELECT body_text, block_index FROM annotations WHERE id = ?').get('ann-1') as {
      body_text: string;
      block_index: number;
    };
    expect(ann1).toEqual({ body_text: 'USER ANNOTATION BODY', block_index: 3 });
    expect(db.prepare('SELECT id FROM annotations WHERE id = ?').get('ann-2')).toBeUndefined();
    const hl1 = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl1.pinned_placement).toBe(true);
    expect(hl1.alignment?.segments[0]?.block_index).toBe(3);
    expect(hl1.materialized_annotation_ids).toEqual(['ann-1']);

    // Ordinary re-import naming the SAME annotation id: existing row is
    // referenced untouched (no overwrite, no duplicate), pin stays set.
    const sameAnnBatch: CommitReadingImportInput = {
      batch_id: 'batch-same-ann',
      imported_highlights: [
        {
          id: 'hl-1',
          record_id: 'rec-1',
          dedupe_key: 'kindle-clippings:fp:aaa',
          quote: 'hello',
          pinned_placement: false,
          alignment: placedAlignment(),
          materialized_annotation_ids: ['ann-1'],
        },
      ],
      annotation_projections: [
        makeProjection('ann-1', 'doc-1', {
          body_text: 'imported overwrite attempt',
          anchor: {
            source_cts_hash: 'doc-1',
            block_index: 9,
            start_offset: 0,
            end_offset: 5,
            relative_progress: 0.9,
            exact: 'hello',
            prefix: '',
            suffix: '',
          },
        }),
      ],
    };
    const result = commitReadingImport(engine, sameAnnBatch, 3000);
    expect(result.annotations_materialized).toBe(0);
    const ann1After = db.prepare('SELECT body_text, block_index FROM annotations WHERE id = ?').get('ann-1') as {
      body_text: string;
      block_index: number;
    };
    expect(ann1After).toEqual({ body_text: 'USER ANNOTATION BODY', block_index: 3 });
    expect(countRows(db, 'annotations')).toBe(1);
    const hl1After = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl1After.pinned_placement).toBe(true);
    expect(hl1After.materialized_annotation_ids).toEqual(['ann-1']);
  });

  it('import preserves reader record fields, merges identifiers missing-key-only, and rejects relinking; direct upsert and link RPC stay authoritative', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Doc 1');
    seedDocument(db, 'doc-2', 'Doc 2');
    upsertReadingRecord(
      engine,
      {
        id: 'rec-1',
        title: 'My Custom Title',
        author: 'Custom Author',
        status: 'paused',
        identifiers: { asin: 'B001', isbn: '111' },
        cover_asset_id: 'cover-1',
        cover_style: { hue: 1 },
        linked_doc_hash: 'doc-1',
        source_progress: { progress: 0.1 },
      },
      1000
    );

    commitReadingImport(
      engine,
      {
        batch_id: 'batch-import-1',
        reading_records: [
          {
            id: 'rec-1',
            title: 'Imported Title',
            author: 'Imported Author',
            status: 'finished',
            identifiers: { asin: 'B999', doi: '10.1' },
            cover_asset_id: 'cover-2',
            cover_style: { hue: 2 },
            linked_doc_hash: 'doc-1',
            source_progress: { progress: 0.9 },
          },
        ],
      },
      2000
    );
    const stored = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(stored.title).toBe('My Custom Title');
    expect(stored.author).toBe('Custom Author');
    expect(stored.status).toBe('paused');
    expect(stored.identifiers).toEqual({ asin: 'B001', isbn: '111', doi: '10.1' });
    expect(stored.cover_asset_id).toBe('cover-1');
    expect(stored.cover_style).toEqual({ hue: 1 });
    expect(stored.linked_doc_hash).toBe('doc-1');
    expect(stored.source_progress).toEqual({ progress: 0.9 });

    // Changing a non-null link during import is rejected atomically.
    expect(() =>
      commitReadingImport(
        engine,
        {
          batch_id: 'batch-relink',
          reading_records: [
            { id: 'rec-1', linked_doc_hash: 'doc-2', source_progress: { progress: 0.5 } },
          ],
        },
        3000
      )
    ).toThrow(/refusing to relink/);
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.source_progress).toEqual({ progress: 0.9 });

    // Direct upsert remains authoritative.
    const direct = upsertReadingRecord(
      engine,
      { id: 'rec-1', title: 'Direct Title', author: 'Direct Author', status: 'finished' },
      4000
    );
    expect(direct.title).toBe('Direct Title');
    expect(direct.author).toBe('Direct Author');
    expect(direct.status).toBe('finished');

    // Explicit link RPC relinks; imports may then fill a null link.
    expect(linkReadingRecordToDocument(engine, 'rec-1', 'doc-2', 5000).linked_doc_hash).toBe('doc-2');
    unlinkReadingRecordFromDocument(engine, 'rec-1', 6000);
    commitReadingImport(
      engine,
      { batch_id: 'batch-fill-link', reading_records: [{ id: 'rec-1', linked_doc_hash: 'doc-1' }] },
      7000
    );
    const refilled = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(refilled.linked_doc_hash).toBe('doc-1');
    expect(refilled.title).toBe('Direct Title');
  });

  it('identical caller stamp re-touch still gets a fresh stamp, so undo of the earlier batch conflicts instead of deleting later state', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Doc 1');
    commitReadingImport(engine, fullBatch(), 1000);
    const recBefore = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    const hlBefore = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;

    // Commit-mode re-touch reusing the exact stored stamp.
    commitReadingImport(
      engine,
      {
        batch_id: 'batch-retouch',
        reading_records: [
          {
            id: 'rec-1',
            source_progress: { progress: 0.7 },
            updated_at: recBefore.updated_at,
            hlc: recBefore.hlc,
          },
        ],
      },
      2000
    );
    const recAfter = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(recAfter.hlc).not.toBe(recBefore.hlc);

    // Direct re-touch of the highlight under its exact stored stamp.
    upsertImportedHighlight(
      engine,
      {
        id: 'hl-1',
        record_id: 'rec-1',
        note: 'later note',
        updated_at: hlBefore.updated_at,
        hlc: hlBefore.hlc,
      },
      2500
    );
    const hlAfter = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hlAfter.hlc).not.toBe(hlBefore.hlc);
    expect(hlAfter.note).toBe('later note');

    const undone = undoReadingImport(engine, 'batch-1', 3000);
    expect(undone.conflicts).toContainEqual({
      entity: 'reading_record',
      id: 'rec-1',
      reason: 'modified_after_batch',
    });
    expect(undone.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'modified_after_batch',
    });
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.title).toBe('Companion Book');
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.source_progress).toEqual({ progress: 0.7 });
    expect(listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')?.note).toBe('later note');
  });

  it('out-of-order undo never leaves a highlight pointing at a deleted annotation', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Doc 1');
    commitReadingImport(engine, fullBatch(), 1000);

    // Batch-2 moves hl-1 to a fresh annotation ann-2 at block 9.
    commitReadingImport(
      engine,
      {
        batch_id: 'batch-2',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            alignment: {
              status: 'placed',
              method: 'exact',
              confidence: 1,
              segments: [
                { block_index: 9, start_offset: 0, end_offset: 5, text: 'hello', method: 'exact', confidence: 1 },
              ],
            },
            materialized_annotation_ids: ['ann-2'],
          },
        ],
        annotation_projections: [
          makeProjection('ann-2', 'doc-1', {
            body_text: 'second',
            anchor: {
              source_cts_hash: 'doc-1',
              block_index: 9,
              start_offset: 0,
              end_offset: 5,
              relative_progress: 0.9,
              exact: 'hello',
              prefix: '',
              suffix: '',
            },
          }),
        ],
      },
      2000
    );

    // Undo batch-1 first (out of order): ann-1 is unreferenced by the
    // surviving hl-1 (now on ann-2), so it is deleted; hl-1 conflicts.
    const undo1 = undoReadingImport(engine, 'batch-1', 3000);
    expect(undo1.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'modified_after_batch',
    });
    expect(db.prepare('SELECT id FROM annotations WHERE id = ?').get('ann-1')).toBeUndefined();

    // Undo batch-2: restoring hl-1 would point it back at the deleted ann-1,
    // so the restore is skipped with materialized_annotation_missing and
    // hl-1 keeps pointing at ann-2, which is therefore protected, not deleted.
    const undo2 = undoReadingImport(engine, 'batch-2', 4000);
    expect(undo2.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'materialized_annotation_missing',
    });
    expect(undo2.conflicts).toContainEqual({
      entity: 'annotation',
      id: 'ann-2',
      reason: 'referenced_by_highlight',
    });
    const hl1 = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl1.materialized_annotation_ids).toEqual(['ann-2']);
    expect(hl1.alignment?.segments[0]?.block_index).toBe(9);
    const ann2 = db.prepare('SELECT body_text FROM annotations WHERE id = ?').get('ann-2') as
      | { body_text: string }
      | undefined;
    expect(ann2?.body_text).toBe('second');
    // No dangling references anywhere.
    const annIds = new Set(
      (db.prepare('SELECT id FROM annotations').all() as Array<{ id: string }>).map((r) => r.id)
    );
    for (const h of listImportedHighlights(engine, 'rec-1')) {
      for (const annId of h.materialized_annotation_ids) expect(annIds.has(annId)).toBe(true);
    }
  });
});

describe('document removal survival', () => {
  it('purge clears the link and materializations but keeps record and highlights', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);

    // Mirror the purgeDocument handler steps that touch reading tables.
    const delQ = buildDeleteDocumentSql('doc-1', 2000);
    db.prepare(delQ.sql).run(...delQ.params);
    const stamp = '000000000002000-0000-test';
    const clearMat = buildClearImportedHighlightMaterializationsSql('rec-1', 2000, stamp);
    db.prepare(clearMat.sql).run(...clearMat.params);
    const clearLink = buildClearReadingRecordLinkSql('doc-1', 2000, stamp);
    db.prepare(clearLink.sql).run(...clearLink.params);
    for (const q of buildPurgeDocumentSqls('doc-1')) db.prepare(q.sql).run(...q.params);

    const record = getStoredReadingRecord(engine, { id: 'rec-1' })!;
    expect(record).not.toBeNull();
    expect(record.linked_doc_hash).toBeNull();
    expect(record.linked_document_available).toBe(false);
    const highlights = listImportedHighlights(engine, 'rec-1');
    expect(highlights).toHaveLength(2);
    expect(highlights[0].materialized_annotation_ids).toEqual([]);
    expect(highlights[0].pinned_placement).toBe(false);
    expect(countRows(db, 'annotations')).toBe(0);
  });
});

describe('workerClient wiring', () => {
  it('posts the reading-import methods with the documented names', async () => {
    const posted: Array<{ method: string; params: unknown }> = [];
    const worker: WorkerLike = {
      postMessage(message: unknown) {
        const req = message as { id: string; method: string; params: unknown };
        posted.push({ method: req.method, params: req.params });
        const result =
          req.method === 'listReadingRecords'
            ? []
            : req.method === 'commitReadingImport'
              ? { batch_id: 'b1', duplicate: false }
              : { ok: true };
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              data: { id: req.id, ok: true, result } satisfies RpcResponse,
            } as MessageEvent<unknown>);
          }
        });
      },
      addEventListener(_type, listener) {
        listeners.push(listener as (event: MessageEvent<unknown>) => void);
      },
      removeEventListener() {},
    };
    const listeners: Array<(event: MessageEvent<unknown>) => void> = [];
    const rpc = new WorkerRpcClient<StorageRpcMap>(() => worker);
    const client = createStorageClient(rpc);

    await expect(client.listReadingRecords()).resolves.toEqual([]);
    await client.commitReadingImport({ batch_id: 'b1' });
    await client.undoReadingImport('b1');
    await client.listImportedHighlights('rec-1');

    expect(posted.map((p) => p.method)).toEqual([
      'listReadingRecords',
      'commitReadingImport',
      'undoReadingImport',
      'listImportedHighlights',
    ]);
    expect(posted[1].params).toEqual({ batch_id: 'b1' });
    rpc.dispose();

    // Keep the builder import referenced by the purge test above honest.
    void mapRowToImportedHighlight;
    void mapRowToStoredReadingRecord;
  });
});

describe('review fixes (flow/storage hardening)', () => {
  it('rejects linking the built-in reading:unsorted record to a document (HIGH #1)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Doc 1');
    upsertReadingRecord(engine, { id: 'reading:unsorted', title: 'Unsorted' }, 1000);
    expect(() =>
      linkReadingRecordToDocument(engine, 'reading:unsorted', 'doc-1', 2000)
    ).toThrow(/reading:unsorted.*cannot be linked|unsorted bucket/i);
    expect(getStoredReadingRecord(engine, { id: 'reading:unsorted' })?.linked_doc_hash).toBeNull();
    expect(getReadingRecordByDocumentHash(engine, 'doc-1')).toBeNull();
  });

  it('rejects a document_unavailable downgrade of an existing placed highlight (HIGH #4)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    expect(() =>
      commitReadingImport(
        engine,
        {
          batch_id: 'batch-downgrade',
          imported_highlights: [
            {
              id: 'hl-1',
              record_id: 'rec-1',
              dedupe_key: 'kindle-clippings:fp:aaa',
              quote: 'hello',
              note: 'margin note',
              alignment: {
                status: 'quote_only',
                method: 'none',
                confidence: 0,
                segments: [],
                reasons: ['document_unavailable'],
                occurrenceCount: 0,
              },
              materialized_annotation_ids: [],
            },
          ],
          annotation_projections: [],
        },
        2000
      )
    ).toThrow(/downgrade.*document_unavailable|orphaned/i);

    const hl = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl.alignment?.status).toBe('placed');
    expect(hl.materialized_annotation_ids).toEqual(['ann-1']);
    expect(countRows(db, 'annotations')).toBe(1);
    expect(countRows(db, 'import_batches')).toBe(1);
  });

  it('allows identical quotes/dedupe keys on two records in one batch, and across batches (MEDIUM #6)', () => {
    const { db, engine } = setup();
    const quoteOnly = {
      status: 'quote_only' as const,
      method: 'none' as const,
      confidence: 0,
      segments: [],
    };
    const mkHighlight = (id: string, recordId: string) => ({
      id,
      record_id: recordId,
      dedupe_key: 'kindle-clippings:fp:shared',
      kind: 'highlight',
      quote: 'Same epigraph',
      location: 'Location 10',
      alignment: quoteOnly,
      materialized_annotation_ids: [],
    });

    const first = commitReadingImport(
      engine,
      {
        batch_id: 'batch-two-records',
        reading_records: [
          { id: 'rec-a', title: 'Book A' },
          { id: 'rec-b', title: 'Book B' },
        ],
        imported_highlights: [
          mkHighlight('hl-a', 'rec-a'),
          mkHighlight('hl-b', 'rec-b'),
        ],
        annotation_projections: [],
      },
      1000
    );
    expect(first.imported_highlights_upserted).toBe(2);
    expect(countRows(db, 'imported_highlights')).toBe(2);
    expect(listImportedHighlights(engine, 'rec-a').map((h) => h.id)).toEqual(['hl-a']);
    expect(listImportedHighlights(engine, 'rec-b').map((h) => h.id)).toEqual(['hl-b']);

    // Re-importing either record under a new batch stays idempotent.
    const again = commitReadingImport(
      engine,
      {
        batch_id: 'batch-two-records-again',
        imported_highlights: [
          mkHighlight('hl-a', 'rec-a'),
          mkHighlight('hl-b', 'rec-b'),
        ],
        annotation_projections: [],
      },
      2000
    );
    expect(again.imported_highlights_upserted).toBe(2);
    expect(countRows(db, 'imported_highlights')).toBe(2);
    expect(listImportedHighlights(engine, 'rec-a')).toHaveLength(1);
    expect(listImportedHighlights(engine, 'rec-b')).toHaveLength(1);
  });

  it('updates an untouched materialized annotation when the source note changes, updates FTS, and undo restores it (MEDIUM #7)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    const before = db
      .prepare('SELECT body_text, updated_at, hlc FROM annotations WHERE id = ?')
      .get('ann-1') as { body_text: string | null; updated_at: number | null; hlc: string | null };
    expect(before.body_text).toBe('margin note');
    const ftsText = () =>
      (
        db.prepare('SELECT text FROM notes_fts WHERE annotation_id = ?').get('ann-1') as
          | { text: string }
          | undefined
      )?.text ?? '';
    expect(ftsText()).toContain('margin note');

    const result = commitReadingImport(
      engine,
      {
        batch_id: 'batch-note-update',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            note: 'updated source note',
            color: 'yellow',
            alignment: placedAlignment(),
            materialized_annotation_ids: ['ann-1'],
          },
        ],
        annotation_projections: [
          makeProjection('ann-1', 'doc-1', { body_text: 'updated source note' }),
        ],
      },
      2000
    );
    expect(result.annotations_materialized).toBe(0);
    const mid = db
      .prepare('SELECT body_text, updated_at, hlc FROM annotations WHERE id = ?')
      .get('ann-1') as { body_text: string | null; updated_at: number | null; hlc: string | null };
    expect(mid.body_text).toBe('updated source note');
    expect(mid.updated_at).toBe(2000);
    expect(mid.hlc).not.toBe(before.hlc);
    expect(ftsText()).toContain('updated source note');
    expect(ftsText()).not.toContain('margin note');

    // Undo restores the exact pre-batch annotation row and FTS text.
    const undone = undoReadingImport(engine, 'batch-note-update', 3000);
    expect(undone.conflicts).toEqual([]);
    expect(undone.restored_annotations).toBe(1);
    const after = db
      .prepare('SELECT body_text, updated_at, hlc FROM annotations WHERE id = ?')
      .get('ann-1') as { body_text: string | null; updated_at: number | null; hlc: string | null };
    expect(after).toEqual(before);
    expect(ftsText()).toContain('margin note');
    expect(listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')?.note).toBe(
      'margin note'
    );
  });

  it('propagates a source note change even when the re-import omits projections (MEDIUM #7)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    commitReadingImport(
      engine,
      {
        batch_id: 'batch-note-no-proj',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            note: 'new from source',
          },
        ],
        annotation_projections: [],
      },
      2000
    );
    const row = db.prepare('SELECT body_text FROM annotations WHERE id = ?').get('ann-1') as {
      body_text: string;
    };
    expect(row.body_text).toBe('new from source');
  });

  it('never overwrites a reader-edited materialized annotation when the source note changes (MEDIUM #7)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    db.prepare('UPDATE annotations SET body_text = ?, updated_at = ?, hlc = ? WHERE id = ?').run(
      'reader margin edit',
      1500,
      'reader-edit-hlc',
      'ann-1'
    );
    const edited = db
      .prepare('SELECT body_text, updated_at, hlc FROM annotations WHERE id = ?')
      .get('ann-1') as { body_text: string | null; updated_at: number | null; hlc: string | null };

    commitReadingImport(
      engine,
      {
        batch_id: 'batch-note-update-reader-edited',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            note: 'source update',
            alignment: placedAlignment(),
            materialized_annotation_ids: ['ann-1'],
          },
        ],
        annotation_projections: [
          makeProjection('ann-1', 'doc-1', { body_text: 'source update' }),
        ],
      },
      2000
    );
    const after = db
      .prepare('SELECT body_text, updated_at, hlc FROM annotations WHERE id = ?')
      .get('ann-1') as { body_text: string | null; updated_at: number | null; hlc: string | null };
    expect(after).toEqual(edited);
    expect(after.body_text).toBe('reader margin edit');
    const hl = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl.note).toBe('source update');
    expect(hl.materialized_annotation_ids).toEqual(['ann-1']);
  });

  it('respects a tombstoned annotation on delete-then-reimport: clears placement without reinserting hidden rows (MEDIUM #8)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    const delQ = buildDeleteAnnotationSql('ann-1', 1500);
    db.prepare(delQ.sql).run(...delQ.params);
    expect(countRows(db, 'deleted_annotations')).toBe(1);

    const result = commitReadingImport(
      engine,
      {
        batch_id: 'batch-after-delete',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            note: 'margin note',
            alignment: placedAlignment(),
            materialized_annotation_ids: ['ann-1'],
          },
        ],
        annotation_projections: [makeProjection('ann-1', 'doc-1')],
      },
      2000
    );
    expect(result.annotations_materialized).toBe(0);
    expect(result.highlights_placed).toBe(0);
    const hl = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl.alignment?.status).toBe('quote_only');
    expect(hl.materialized_annotation_ids).toEqual([]);
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.placed_highlight_count).toBe(0);
    const batchSummary = getImportBatch(engine, 'batch-after-delete')?.summary;
    expect(batchSummary?.highlights_placed).toBe(0);
    expect(batchSummary?.highlights_quote_only).toBe(1);
    expect(batchSummary?.highlights_needs_review).toBe(0);
    // The hidden row is left hidden (not reinserted, not duplicated).
    expect(countRows(db, 'annotations')).toBe(1);
    expect(countRows(db, 'deleted_annotations')).toBe(1);
    const visibleQ = buildVisibleAnnotationsSql({
      local_doc_hash: 'doc-1',
      group_id: PERSONAL_GROUP_ID,
      current_user_id: 'reader-1',
      start_block: 0,
      end_block: 99,
    });
    expect(db.prepare(visibleQ.sql).all(...visibleQ.params)).toEqual([]);

    // Undo cannot restore the placed before-image while the annotation is
    // tombstoned; the highlight stays safely downgraded instead of dangling.
    const undone = undoReadingImport(engine, 'batch-after-delete', 3000);
    expect(undone.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'materialized_annotation_missing',
    });
    const afterUndo = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(afterUndo.alignment?.status).toBe('quote_only');
    expect(afterUndo.materialized_annotation_ids).toEqual([]);
  });

  it('respects a purged tombstoned annotation on purge-then-reimport and keeps undo coherent (MEDIUM #8)', () => {
    const { db, engine } = setup();
    seedDocument(db, 'doc-1', 'Linked Title');
    commitReadingImport(engine, fullBatch(), 1000);
    const delQ = buildDeleteAnnotationSql('ann-1', 1500);
    db.prepare(delQ.sql).run(...delQ.params);
    for (const q of buildPurgeAnnotationSql('ann-1')) {
      db.prepare(q.sql).run(...q.params);
    }
    expect(countRows(db, 'annotations')).toBe(0);
    expect(countRows(db, 'deleted_annotations')).toBe(1);

    const result = commitReadingImport(
      engine,
      {
        batch_id: 'batch-after-purge',
        imported_highlights: [
          {
            id: 'hl-1',
            record_id: 'rec-1',
            dedupe_key: 'kindle-clippings:fp:aaa',
            quote: 'hello',
            note: 'margin note',
            alignment: placedAlignment(),
            materialized_annotation_ids: ['ann-1'],
          },
        ],
        annotation_projections: [makeProjection('ann-1', 'doc-1')],
      },
      2000
    );
    expect(result.annotations_materialized).toBe(0);
    expect(result.highlights_placed).toBe(0);
    const hl = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(hl.alignment?.status).toBe('quote_only');
    expect(hl.materialized_annotation_ids).toEqual([]);
    expect(getStoredReadingRecord(engine, { id: 'rec-1' })?.placed_highlight_count).toBe(0);
    expect(countRows(db, 'annotations')).toBe(0);
    expect(countRows(db, 'deleted_annotations')).toBe(1);

    // Undo cannot restore the pre-batch placed state because the annotation
    // is genuinely gone; the highlight stays safely downgraded with no dangle.
    const undone = undoReadingImport(engine, 'batch-after-purge', 3000);
    expect(undone.conflicts).toContainEqual({
      entity: 'imported_highlight',
      id: 'hl-1',
      reason: 'materialized_annotation_missing',
    });
    const afterUndo = listImportedHighlights(engine, 'rec-1').find((h) => h.id === 'hl-1')!;
    expect(afterUndo.alignment?.status).toBe('quote_only');
    expect(afterUndo.materialized_annotation_ids).toEqual([]);
    expect(countRows(db, 'annotations')).toBe(0);
  });
});