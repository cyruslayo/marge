import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildPassageAnchors } from '../core/passage';
import { normalizeText } from '../core/textNormalize';
import type { Annotation, CanonicalDocument } from '../core/types';
import { circleChapterNotes } from '../ui/circleNotes';
import { applyInboundAnnotation, toWireAnnotation } from '../ui/useGroupSync';
import { commitReadingImport, undoReadingImport, type ReadingImportDb } from './readingImportStorage';
import { PERSONAL_GROUP_ID, type SaveAnnotationInput, type VisibleAnnotation } from './rpcTypes';
import { handleStorageRpc } from './storageHandler';
import {
  buildSaveAnnotationSql,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  CURRENT_SCHEMA_VERSION,
  mapRowToVisibleAnnotation,
  runSchemaMigrations,
  SCHEMA_MIGRATION_SQL,
  type SqlQuery,
} from './storageSchema';

const DOC: CanonicalDocument = {
  cts_hash: 'doc-p',
  title: 'Passage',
  shingle_signature: [],
  total_blocks: 4,
  blocks: ['Paragraph one.', 'Yes.', 'Paragraph three.', 'Paragraph four.'].map((text, i) => ({
    block_index: i,
    text,
    normalized_text: normalizeText(text),
    chapter_index: 0,
  })),
};

function passage(id: string, overrides: Partial<Annotation> = {}): Annotation {
  return {
    id,
    doc_hash: DOC.cts_hash,
    group_id: `g-${id}`,
    author_id: 'friend',
    type: 'comment',
    ...buildPassageAnchors(DOC, { blockIndex: 0, offset: 0 }, { blockIndex: 2, offset: 9 })!,
    continuation_signature: 'rest-sig',
    body_text: 'a note',
    created_at: 1,
    hlc: '2',
    ...overrides,
  };
}

/** A save as an older app would send it: no continuation fields at all. */
function oldClient(ann: Annotation): Annotation {
  const { continuation: _c, continuation_signature: _s, ...rest } = ann;
  return rest;
}

function visible(groupId: string, start = 0, end = 3): Promise<VisibleAnnotation[]> {
  return handleStorageRpc('getVisibleAnnotations', {
    local_doc_hash: DOC.cts_hash,
    group_id: groupId,
    current_user_id: 'me',
    start_block: start,
    end_block: end,
  });
}

const read = (block: number, offset: number) =>
  handleStorageRpc('updateProgress', {
    cts_hash: DOC.cts_hash,
    high_water_block: block,
    high_water_offset: offset,
    force: true,
  });

const storage = {
  saveAnnotation: (input: SaveAnnotationInput) => handleStorageRpc('saveAnnotation', input),
  deleteAnnotation: (id: string) => handleStorageRpc('deleteAnnotation', { id }),
  restoreAnnotation: (id: string) => handleStorageRpc('restoreAnnotation', { id }),
};

describe('passages in storage', () => {
  beforeAll(async () => {
    await handleStorageRpc('upsertDocument', {
      cts_hash: DOC.cts_hash,
      title: DOC.title,
      opfs_cts_path: '/x',
      total_blocks: 4,
      shingle_signature: [],
    });
  });

  it('hides a friend passage until its last block is reached', async () => {
    await applyInboundAnnotation(toWireAnnotation(passage('shield')), DOC, 'g-shield', ['me'], storage);
    await read(0, 14);
    expect(await visible('g-shield')).toEqual([]);
    await read(2, 8);
    expect(await visible('g-shield')).toEqual([]);
    await read(2, 9);
    const [note] = await visible('g-shield');
    expect(note.continuation).toHaveLength(2);
    expect(note.continuation_signature).toBe('rest-sig');
    expect(note.local_continuation?.map((p) => p.block_index)).toEqual([1, 2]);
    // A range that touches only a later block still returns it.
    expect(await visible('g-shield', 2, 3)).toHaveLength(1);
    expect(await visible('g-shield', 3, 3)).toEqual([]);
    const byBlock = new Map([[0, [note]]]);
    expect(circleChapterNotes(byBlock, 0, 3, 1, () => false)).toEqual([]);
    expect(circleChapterNotes(byBlock, 0, 3, 2, () => false)).toHaveLength(1);
  });

  it('never lets an out-of-order continuation show a note early', async () => {
    const later = buildPassageAnchors(DOC, { blockIndex: 2, offset: 0 }, { blockIndex: 3, offset: 9 })!;
    const piece = (block: number) => ({ ...later.continuation![0], block_index: block });
    for (const [id, continuation] of [
      ['unordered', [piece(3), piece(0)]],
      ['before', [piece(0)]],
    ] as const) {
      const wire = toWireAnnotation(passage(id, { anchor: later.anchor }));
      await applyInboundAnnotation(
        { ...wire, continuation: [...continuation] },
        DOC,
        `g-${id}`,
        ['me'],
        storage
      );
      await read(1, 99);
      expect(await visible(`g-${id}`)).toEqual([]);
      await read(2, later.anchor.end_offset);
      expect(await visible(`g-${id}`)).toHaveLength(1);
    }
  });

  it('places a note with a newer local edit in a book the older group copy resolved to', async () => {
    const ann = passage('moved');
    await storage.saveAnnotation({ ...ann, body_text: 'edited here', hlc: '9' });
    await storage.saveAnnotation({
      ...ann,
      sync_status: 'synced',
      local_doc_hash: 'doc-b',
      local_block_index: 10,
      local_start_offset: 0,
      local_end_offset: 14,
      local_continuation: [{ block_index: 11, start_offset: 0, end_offset: 4 }],
    });
    const [note] = await handleStorageRpc('getVisibleAnnotations', {
      local_doc_hash: 'doc-b',
      group_id: 'g-moved',
      current_user_id: 'friend',
      start_block: 0,
      end_block: 20,
    });
    expect(note).toMatchObject({
      body_text: 'edited here',
      local_block_index: 10,
      local_continuation: [{ block_index: 11, start_offset: 0, end_offset: 4 }],
    });
  });

  it('keeps the shield closed when an older copy lands in another edition', async () => {
    const ann = passage('elsewhere');
    await storage.saveAnnotation({ ...ann, local_doc_hash: 'other-book' });
    await applyInboundAnnotation(
      { ...toWireAnnotation(oldClient(ann)), hlc: '9' },
      DOC,
      'g-elsewhere',
      ['me'],
      storage
    );
    await read(1, 99);
    expect(await visible('g-elsewhere')).toEqual([]);
    await read(2, 99);
    expect(await visible('g-elsewhere')).toHaveLength(1);
  });

  it('keeps the continuation when an older client re-saves the note, and through reactions', async () => {
    const ann = passage('keep', { author_id: 'me' });
    await storage.saveAnnotation({ ...ann, sync_status: 'synced' });
    await applyInboundAnnotation(
      { ...toWireAnnotation(oldClient(ann)), hlc: '3', reactions: { '👍': ['x'] } },
      DOC,
      'g-keep',
      ['me'],
      storage
    );
    const [kept] = await visible('g-keep');
    expect(kept.reactions).toEqual({ '👍': ['x'] });
    expect(kept.continuation).toEqual(ann.continuation);
    expect(kept.continuation_signature).toBe('rest-sig');
    expect(kept.local_continuation).toHaveLength(2);

    const reacted = await handleStorageRpc('toggleReaction', {
      annotation_id: ann.id,
      user_id: 'me',
      emoji: '🔥',
      hlc: '4',
      updated_at: 4,
    });
    expect(reacted?.local_continuation).toHaveLength(2);
    expect(toWireAnnotation(reacted!).continuation).toEqual(ann.continuation);
    expect(toWireAnnotation(reacted!)).not.toHaveProperty('local_continuation');
  });

  it('leaves newer local edits and cached audio alone when the group is replayed', async () => {
    const ann = passage('replay', { type: 'voice' });
    await storage.saveAnnotation({ ...ann, audio_opfs_path: '/audio/a.opus', sync_status: 'synced' });
    // A transcript made here and never sent.
    await storage.saveAnnotation({
      ...ann,
      audio_opfs_path: '/audio/a.opus',
      transcript_text: 'my transcript',
      hlc: '5',
      sync_status: 'local',
    });
    await applyInboundAnnotation(toWireAnnotation(ann), DOC, 'g-replay', ['me'], storage);
    let [note] = await visible('g-replay');
    expect(note).toMatchObject({ transcript_text: 'my transcript', hlc: '5', sync_status: 'local' });

    // The same version replayed keeps the audio this device already has.
    await applyInboundAnnotation(
      toWireAnnotation({ ...ann, hlc: '5' }),
      DOC,
      'g-replay',
      ['me'],
      storage
    );
    [note] = await visible('g-replay');
    expect(note.audio_opfs_path).toBe('/audio/a.opus');
  });

  it('fills in a continuation an older build dropped, without undoing a newer local edit', async () => {
    const ann = passage('backfill');
    await storage.saveAnnotation({ ...oldClient(ann), body_text: 'edited here', hlc: '9' });
    await applyInboundAnnotation(toWireAnnotation(ann), DOC, 'g-backfill', ['me'], storage);
    const [note] = await visible('g-backfill');
    expect(note.body_text).toBe('edited here');
    expect(note.continuation).toEqual(ann.continuation);
    expect(note.local_continuation).toHaveLength(2);
  });

  it('writes a single-block note exactly as before', async () => {
    const single = oldClient(passage('single'));
    expect(JSON.stringify(toWireAnnotation(single))).toBe(
      JSON.stringify({ ...single, waveform_peaks: undefined })
    );
    await applyInboundAnnotation(toWireAnnotation(single), DOC, 'g-single', ['me'], storage);
    const [note] = await visible('g-single');
    for (const key of ['continuation', 'continuation_signature', 'local_continuation']) {
      expect(note).not.toHaveProperty(key);
    }
    expect(buildSaveAnnotationSql({ ...single, continuation: [] }).params.slice(-2)).toEqual([
      null,
      null,
    ]);
    expect(buildUpsertResolvedAnchorSql(single).params.slice(-3)).toEqual([null, null, null]);
  });

  it('tolerates malformed stored JSON', () => {
    const row = { id: 'x', continuation_json: '{', local_continuation_json: '[1]' };
    expect(mapRowToVisibleAnnotation(row)).not.toHaveProperty('continuation');
    expect(mapRowToVisibleAnnotation(row)).not.toHaveProperty('local_continuation');
  });
});

function adapter(db: DatabaseSync) {
  return {
    exec(arg: unknown) {
      if (typeof arg === 'string') return db.exec(arg);
      const opts = arg as { sql: string; bind?: unknown[]; returnValue?: string };
      const stmt = db.prepare(opts.sql);
      const params = (opts.bind ?? []) as never[];
      return opts.returnValue === 'resultRows' ? stmt.all(...params) : stmt.run(...params);
    },
  };
}

const run = (db: DatabaseSync, q: SqlQuery) => db.prepare(q.sql).run(...(q.params as never[]));

describe('passage schema upgrade', () => {
  it('upgrades a v8 database, keeps its notes and resets the sync cursors once', () => {
    const db = new DatabaseSync(':memory:');
    // The v8 shape: today's schema without the v9 columns.
    db.exec(
      SCHEMA_MIGRATION_SQL.replace(
        /,\s*continuation_json TEXT,\s*continuation_signature TEXT/,
        ''
      ).replace(
        /,\s*local_continuation_json TEXT,\s*local_last_block INTEGER,\s*local_last_offset INTEGER/,
        ''
      )
    );
    db.exec('PRAGMA user_version = 8');
    db.exec(`
      INSERT INTO annotations (id, doc_hash, group_id, author_id, type, source_cts_hash,
        block_index, start_offset, end_offset, relative_progress, exact, prefix, suffix, created_at)
      VALUES ('old', 'd', 'g', 'u', 'comment', 'd', 0, 0, 1, 0, 'x', '', '', 0);
      INSERT INTO local_resolved_anchors VALUES ('old', 'd', 0, 0, 1, 'exact');
      INSERT INTO sync_cursors (group_id, last_seq, updated_at) VALUES ('g', 42, 0);
    `);
    const cursor = () => db.prepare('SELECT last_seq FROM sync_cursors').get()?.last_seq;
    const columns = (table: string) =>
      db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    expect(columns('annotations')).not.toContain('continuation_json');

    runSchemaMigrations(adapter(db));
    expect(cursor()).toBe(0);
    expect(columns('annotations')).toEqual(
      expect.arrayContaining(['continuation_json', 'continuation_signature'])
    );
    expect(columns('local_resolved_anchors')).toEqual(
      expect.arrayContaining(['local_continuation_json', 'local_last_block', 'local_last_offset'])
    );
    expect(db.prepare('SELECT exact FROM annotations').get()?.exact).toBe('x');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(CURRENT_SCHEMA_VERSION);

    db.exec('UPDATE sync_cursors SET last_seq = 7');
    runSchemaMigrations(adapter(db));
    expect(cursor()).toBe(7);
  });

  it('keeps the continuation when an import that overwrote a note is undone', () => {
    const db = new DatabaseSync(':memory:');
    runSchemaMigrations(adapter(db));
    const engine: ReadingImportDb = {
      query: (sql, params = []) =>
        db.prepare(sql).all(...(params as never[])) as unknown as Record<string, unknown>[],
      run: (sql, params = []) => void db.prepare(sql).run(...(params as never[])),
      transaction: (fn) => fn(),
    };
    run(
      db,
      buildUpsertDocumentSql({
        cts_hash: DOC.cts_hash,
        title: DOC.title,
        opfs_cts_path: '/x',
        total_blocks: 4,
        shingle_signature: [],
      })
    );
    const ann = passage('ann-1', { group_id: PERSONAL_GROUP_ID });
    run(db, buildSaveAnnotationSql(ann));
    run(db, buildUpsertResolvedAnchorSql(ann));
    const stored = () => [
      db.prepare('SELECT continuation_json, continuation_signature FROM annotations').get(),
      db
        .prepare(
          'SELECT local_continuation_json, local_last_block, local_last_offset FROM local_resolved_anchors'
        )
        .get(),
    ];
    const before = stored();
    expect(before[1]).toMatchObject({ local_last_block: 2, local_last_offset: 9 });

    const importNote = (batch_id: string, note: string, now: number) =>
      commitReadingImport(
        engine,
        {
          batch_id,
          source: { id: 's1', kind: 'kindle-clippings', label: 'Kindle' },
          reading_records: [{ id: 'r1', title: 'Book', linked_doc_hash: DOC.cts_hash }],
          imported_highlights: [
            {
              id: 'h1',
              record_id: 'r1',
              dedupe_key: 'k1',
              quote: 'Paragraph one.',
              note,
              materialized_annotation_ids: [ann.id],
            },
          ],
        },
        now
      );
    const body = () => db.prepare('SELECT body_text FROM annotations').get()?.body_text;
    importNote('b1', 'a note', 1000);
    importNote('b2', 'from the source', 2000);
    expect(body()).toBe('from the source');
    // Undo rewrites the whole row from its column lists.
    undoReadingImport(engine, 'b2', 3000);
    expect(body()).toBe('a note');
    expect(stored()).toEqual(before);
  });
});
