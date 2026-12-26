import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  BEFORE_STORAGE_RELEASE,
  type RpcRequest,
  type RpcResponse,
  type StorageRpcMap,
  type StorageStatus,
} from './rpcTypes';
import {
  buildChapterHotspotsSql,
  buildClearBookShelvesSql,
  buildClearDocumentTombstoneSql,
  buildCreateShelfSql,
  buildDeleteDocumentSql,
  buildDeleteShelfSqls,
  buildFindShelfByNameSql,
  buildInsertBookShelfSql,
  buildListDocumentAudioPathsSql,
  buildPurgeDocumentSqls,
  buildRestoreDocumentSql,
  SQL_LIST_BOOK_SHELVES,
  SQL_LIST_SHELVES,
  mapRowToShelf,
  mapRowsToBookShelfMap,
  buildUpdateDocumentTitleSql,
  SQL_LIST_DELETED_DOCUMENTS,
  buildDeleteAnnotationSql,
  buildDeleteBookmarkSql,
  buildFindBookmarkAtSql,
  buildListBookmarksSql,
  buildListAllBookmarksSql,
  buildSaveBookmarkSql,
  mapRowToBookmark,
  buildMarkSampleSql,
  buildPurgeAnnotationSql,
  buildReadingDayKeysSql,
  buildReadingStatsSql,
  buildRecordReadingActivitySql,
  buildRestoreAnnotationSql,
  buildGetPositionSql,
  buildSavePositionSql,
  buildTouchOpenedSql,
  buildUpdateReadingStatsSql,
  buildUpsertDocumentMetaSql,
  mapRowToReadingPosition,
  SQL_LIST_DOCUMENTS_MISSING_META,
  buildInitProgressSql,
  buildMarkAudioCachedSql,
  buildSaveAnnotationSql,
  buildUpcomingVoicePrefetchSql,
  buildUpdateProgressSql,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  buildAllNotesSql,
  buildBookNotebookSql,
  buildHiddenCountSql,
  buildVisibleAnnotationsSql,
  buildVisibleCountsByDocSql,
  mapRowToNotebookAnnotation,
  mapRowToHotspot,
  mapRowToReadingStats,
  mapRowToStoredDocument,
  mapRowToVisibleAnnotation,
  mapRowToVoicePrefetch,
  SCHEMA_MIGRATION_SQL,
  SQL_LIST_DOCUMENTS,
  buildAckOutboxSql,
  buildDeleteNoteFtsSql,
  buildEnqueueOutboxSql,
  buildFailOutboxSql,
  buildGetSyncCursorSql,
  buildHasPendingDeleteSql,
  buildInsertBlockFtsSql,
  buildInsertNoteFtsSql,
  buildListDueOutboxSql,
  buildMarkAnnotationSyncedSql,
  mapRowToOutboxEntry,
  buildNewlyUnsealedPredictionsSql,
  buildSafeFtsQuery,
  buildSearchBlocksFtsSql,
  buildSearchNotesFtsSql,
  buildResetSyncCursorsSql,
  buildSetSyncCursorSql,
  CURRENT_SCHEMA_VERSION,
  runSchemaMigrations,
  type SqlQuery,
} from './storageSchema';
import { drainGroupOutbox } from './outboxDrainer';
import { purgeHiddenAnnotations } from './annotationSweep';
import { createStorageSession, LOCK_RETRY_DELAYS_MS } from './storageSession';
import {
  attachStorageLifecycle,
  createStorageClient,
  WorkerRpcClient,
  type ChannelLike,
  type WorkerLike,
} from './workerClient';
import { compileEpubToCTS } from '../core/epubCompiler';
import type { CanonicalDocument } from '../core/types';
import { extractCtsAnchor } from '../ui/readerHelpers';
import {
  buildSampleBookEpub,
  loadSampleBook,
  SAMPLE_BOOK_ID,
  type SampleBookDeps,
} from '../ui/sampleBook';
import { applyInboundAnnotation, toDeletionWire } from '../ui/useGroupSync';

class MockWorker implements WorkerLike {
  private messageListeners: Array<(event: MessageEvent<unknown>) => void> = [];
  private errorListeners: Array<(event: ErrorEvent) => void> = [];
  public posted: Array<{ message: unknown; transfer?: Transferable[] }> = [];

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
  }

  addEventListener(
    type: 'message' | 'error',
    listener: (event: MessageEvent<unknown> | ErrorEvent) => void
  ): void {
    if (type === 'message') {
      this.messageListeners.push(listener as (event: MessageEvent<unknown>) => void);
    } else {
      this.errorListeners.push(listener as (event: ErrorEvent) => void);
    }
  }

  emitMessage(data: RpcResponse): void {
    const ev = { data } as MessageEvent<unknown>;
    for (const listener of this.messageListeners) {
      listener(ev);
    }
  }

  emitError(message: string): void {
    const ev = { message } as ErrorEvent;
    for (const listener of this.errorListeners) {
      listener(ev);
    }
  }
}

function execQuery(db: InstanceType<typeof DatabaseSync>, q: SqlQuery): void {
  db.prepare(q.sql).run(...q.params);
}

function allQuery(
  db: InstanceType<typeof DatabaseSync>,
  q: SqlQuery
): Record<string, unknown>[] {
  return db.prepare(q.sql).all(...q.params) as Record<string, unknown>[];
}

describe('WorkerRpcClient Framing & Error Handling', () => {
  it('correlates out-of-order responses by UUID and forwards Transferable[]', async () => {
    const mock = new MockWorker();
    const client = new WorkerRpcClient<StorageRpcMap>(() => mock);

    const buf = new ArrayBuffer(16);
    const p1 = client.call('init', undefined);
    const p2 = client.call('listDocuments', undefined, [buf]);

    expect(mock.posted.length).toBe(2);
    const req1 = mock.posted[0].message as RpcRequest;
    const req2 = mock.posted[1].message as RpcRequest;

    expect(req1.id).toBeTypeOf('string');
    expect(req2.id).toBeTypeOf('string');
    expect(req1.id).not.toBe(req2.id);
    expect(mock.posted[1].transfer).toEqual([buf]);

    // Respond out of order: req2 first, then req1
    mock.emitMessage({ id: req2.id, ok: true, result: [] });
    mock.emitMessage({ id: req1.id, ok: true, result: { storageMode: 'opfs' } });

    await expect(p2).resolves.toEqual([]);
    await expect(p1).resolves.toEqual({ storageMode: 'opfs' });
  });

  it('propagates RPC errors and uncaught worker errors', async () => {
    const mock = new MockWorker();
    const client = new WorkerRpcClient<StorageRpcMap>(() => mock);

    const pErr = client.call('init', undefined);
    const req = mock.posted[0].message as RpcRequest;
    mock.emitMessage({
      id: req.id,
      ok: false,
      error: { message: 'OPFS quota exceeded' },
    });
    await expect(pErr).rejects.toThrow('OPFS quota exceeded');

    const pCrash = client.call('listDocuments', undefined);
    mock.emitError('Worker crashed unexpectedly');
    await expect(pCrash).rejects.toThrow('Worker crashed unexpectedly');
  });
});

describe('SQLite Storage Schema & Spoiler-Shield Queries', () => {
  function setupDb() {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    const docHash = 'doc_hash_alpha';
    execQuery(
      db,
      buildUpsertDocumentSql(
        {
          cts_hash: docHash,
          title: 'Test Novel',
          opfs_cts_path: `/docs/${docHash}.cts.json`,
          total_blocks: 100,
          shingle_signature: [1, 2, 3, 4],
        },
        1000
      )
    );
    execQuery(db, buildInitProgressSql(docHash, 1000));
    return { db, docHash };
  }

  it('stores documents and enforces monotonic reading progress', () => {
    const { db, docHash } = setupDb();

    const initialDocs = (db.prepare(SQL_LIST_DOCUMENTS).all() as Record<string, unknown>[]).map(
      mapRowToStoredDocument
    );
    expect(initialDocs).toHaveLength(1);
    expect(initialDocs[0].high_water_block).toBe(0);
    expect(initialDocs[0].high_water_offset).toBe(0);

    // Advance forward to block 10, offset 25
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 10,
        high_water_offset: 25,
      })
    );

    // Attempt backward move to block 5 -> must be ignored
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 5,
        high_water_offset: 99,
      })
    );

    // Same block with smaller offset -> must be ignored
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 10,
        high_water_offset: 12,
      })
    );

    let docs = (db.prepare(SQL_LIST_DOCUMENTS).all() as Record<string, unknown>[]).map(
      mapRowToStoredDocument
    );
    expect(docs[0].high_water_block).toBe(10);
    expect(docs[0].high_water_offset).toBe(25);

    // Force rewind to block 3, offset 0
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 3,
        high_water_offset: 0,
        force: true,
      })
    );
    docs = (db.prepare(SQL_LIST_DOCUMENTS).all() as Record<string, unknown>[]).map(
      mapRowToStoredDocument
    );
    expect(docs[0].high_water_block).toBe(3);
    expect(docs[0].high_water_offset).toBe(0);
  });

  it('enforces Spoiler Shield: hides unread annotations, shows own, reveals on advance or debrief_mode', () => {
    const { db, docHash } = setupDb();

    // Reader is at block 5, offset 20
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 5,
        high_water_offset: 20,
      })
    );

    const insertAnn = (
      id: string,
      author_id: string,
      block: number,
      start: number,
      end: number
    ) => {
      const input = {
        id,
        doc_hash: docHash,
        group_id: 'group-1',
        author_id,
        type: 'comment' as const,
        anchor: {
          source_cts_hash: docHash,
          block_index: block,
          start_offset: start,
          end_offset: end,
          relative_progress: block / 100,
          exact: 'sample',
          prefix: 'pre ',
          suffix: ' post',
        },
        body_text: `Note ${id}`,
        created_at: 2000,
      };
      execQuery(db, buildSaveAnnotationSql(input));
      execQuery(db, buildUpsertResolvedAnchorSql(input));
    };

    insertAnn('read-past', 'friend-1', 4, 0, 10); // block < 5 -> visible
    insertAnn('same-block-before', 'friend-1', 5, 5, 20); // block == 5, end <= 20 -> visible
    insertAnn('same-block-ahead', 'friend-1', 5, 15, 25); // block == 5, end > 20 -> HIDDEN
    insertAnn('future-other', 'friend-2', 8, 0, 10); // block > 5 -> HIDDEN
    insertAnn('future-own', 'me', 12, 0, 10); // own annotation -> ALWAYS visible

    const visibleBefore = allQuery(
      db,
      buildVisibleAnnotationsSql({
        local_doc_hash: docHash,
        group_id: 'group-1',
        current_user_id: 'me',
        start_block: 0,
        end_block: 20,
        debrief_mode: false,
      })
    ).map(mapRowToVisibleAnnotation);

    expect(visibleBefore.map((a) => a.id)).toEqual([
      'read-past',
      'same-block-before',
      'future-own',
    ]);

    // Advance progress to block 8, offset 10 -> reveals same-block-ahead and future-other
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 8,
        high_water_offset: 10,
      })
    );

    const visibleAfterAdvance = allQuery(
      db,
      buildVisibleAnnotationsSql({
        local_doc_hash: docHash,
        group_id: 'group-1',
        current_user_id: 'me',
        start_block: 0,
        end_block: 20,
        debrief_mode: false,
      })
    ).map(mapRowToVisibleAnnotation);

    expect(visibleAfterAdvance.map((a) => a.id)).toEqual([
      'read-past',
      'same-block-before',
      'same-block-ahead',
      'future-other',
      'future-own',
    ]);

    // Reset progress to 0, but enable debrief_mode -> all visible
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 0,
        high_water_offset: 0,
        force: true,
      })
    );

    const visibleDebrief = allQuery(
      db,
      buildVisibleAnnotationsSql({
        local_doc_hash: docHash,
        group_id: 'group-1',
        current_user_id: 'me',
        start_block: 0,
        end_block: 20,
        debrief_mode: true,
      })
    ).map(mapRowToVisibleAnnotation);

    expect(visibleDebrief).toHaveLength(5);
  });

  it('keeps the reader’s own notes and archived circles on the page, and nobody else’s', () => {
    const { db, docHash } = setupDb();
    execQuery(db, buildUpdateProgressSql({ cts_hash: docHash, high_water_block: 5, high_water_offset: 0 }));
    const add = (id: string, group_id: string, author_id: string, block = 1) => {
      const input = {
        id,
        doc_hash: docHash,
        group_id,
        author_id,
        type: 'comment' as const,
        anchor: {
          source_cts_hash: docHash,
          block_index: block,
          start_offset: 0,
          end_offset: 5,
          relative_progress: 0,
          exact: 'sample',
          prefix: '',
          suffix: '',
        },
        body_text: id,
        created_at: 2000,
      };
      execQuery(db, buildSaveAnnotationSql(input));
      execQuery(db, buildUpsertResolvedAnchorSql(input));
    };
    add('circle', 'new', 'friend');
    add('private', 'local-circle', 'me-before-sign-in');
    add('private-ahead', 'local-circle', 'me-before-sign-in', 9);
    add('mine-in-old', 'left', 'me');
    add('friend-in-left', 'left', 'friend');
    add('friend-in-archived', 'archived', 'friend');
    add('friend-in-archived-ahead', 'archived', 'friend', 9);
    const page = (whole_margin?: { own_ids: string[]; kept_group_ids: string[] }) =>
      allQuery(
        db,
        buildVisibleAnnotationsSql({
          local_doc_hash: docHash,
          group_id: 'new',
          current_user_id: 'me',
          start_block: 0,
          end_block: 20,
          whole_margin,
        })
      )
        .map((row) => mapRowToVisibleAnnotation(row).id)
        .sort();
    expect(page()).toEqual(['circle']);
    expect(page({ own_ids: ['me-before-sign-in'], kept_group_ids: ['archived'] })).toEqual([
      'circle',
      'friend-in-archived',
      'mine-in-old',
      'private',
      'private-ahead',
    ]);
  });

  it('supports voice prefetch lookahead, cache marking, and chapter hotspots', () => {
    const { db, docHash } = setupDb();
    execQuery(
      db,
      buildUpdateProgressSql({
        cts_hash: docHash,
        high_water_block: 10,
        high_water_offset: 0,
      })
    );

    const saveVoice = (id: string, author_id: string, block: number, remoteUrl: string) => {
      const input = {
        id,
        doc_hash: docHash,
        group_id: 'g1',
        author_id,
        type: 'voice' as const,
        anchor: {
          source_cts_hash: docHash,
          block_index: block,
          start_offset: 0,
          end_offset: 5,
          relative_progress: block / 100,
          exact: 'voice',
          prefix: '',
          suffix: '',
        },
        audio_remote_url: remoteUrl,
        created_at: 3000,
      };
      execQuery(db, buildSaveAnnotationSql(input));
      execQuery(db, buildUpsertResolvedAnchorSql(input));
    };

    saveVoice('v1', 'u1', 12, 'https://cdn.example/v1.opus');
    saveVoice('v2', 'u2', 12, 'https://cdn.example/v2.opus');
    saveVoice('v3', 'u1', 20, 'https://cdn.example/v3.opus');
    saveVoice('v4-far', 'u3', 40, 'https://cdn.example/v4.opus');

    const prefetch = allQuery(
      db,
      buildUpcomingVoicePrefetchSql({
        local_doc_hash: docHash,
        group_id: 'g1',
        lookahead_blocks: 15,
      })
    ).map(mapRowToVoicePrefetch);
    expect(prefetch.map((p) => p.annotation_id)).toEqual(['v1', 'v2', 'v3']);

    // Mark v1 cached -> no longer returned in prefetch
    execQuery(
      db,
      buildMarkAudioCachedSql({
        annotation_id: 'v1',
        audio_opfs_path: '/audio/v1.opus',
      })
    );
    const prefetchAfter = allQuery(
      db,
      buildUpcomingVoicePrefetchSql({
        local_doc_hash: docHash,
        group_id: 'g1',
        lookahead_blocks: 15,
      })
    ).map(mapRowToVoicePrefetch);
    expect(prefetchAfter.map((p) => p.annotation_id)).toEqual(['v2', 'v3']);

    // Hotspots: block 12 has 2 distinct authors (u1, u2), block 20 has 1 author
    const hotspots = allQuery(
      db,
      buildChapterHotspotsSql({
        local_doc_hash: docHash,
        group_id: 'g1',
        start_block: 0,
        end_block: 50,
        limit: 8,
      })
    ).map(mapRowToHotspot);

    expect(hotspots[0]).toEqual({
      local_block_index: 12,
      distinct_authors: 2,
      annotation_count: 2,
    });
    expect(hotspots[1]).toEqual({
      local_block_index: 20,
      distinct_authors: 1,
      annotation_count: 1,
    });
  });
});

describe('Reading position storage', () => {
  it('is added to an existing database and moves backwards without touching the high-water mark', () => {
    const db = new DatabaseSync(':memory:');
    // A database created before reading_position existed.
    db.exec(
      'CREATE TABLE reading_progress (cts_hash TEXT PRIMARY KEY, high_water_block INTEGER NOT NULL DEFAULT 0, high_water_offset INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)'
    );
    execQuery(db, buildUpdateProgressSql({ cts_hash: 'h', high_water_block: 40, high_water_offset: 7 }));
    db.exec(SCHEMA_MIGRATION_SQL);
    expect(allQuery(db, buildGetPositionSql('h'))).toEqual([]);

    const spot = { cts_hash: 'h', chapter_index: 2, block_index: 31, chapter_ratio: 0.5 };
    execQuery(db, buildSavePositionSql(spot));
    execQuery(db, buildSavePositionSql({ ...spot, chapter_index: 0, block_index: 3, chapter_ratio: 0.25 }));

    expect(mapRowToReadingPosition(allQuery(db, buildGetPositionSql('h'))[0])).toEqual({
      cts_hash: 'h',
      chapter_index: 0,
      block_index: 3,
      chapter_ratio: 0.25,
    });
    expect(db.prepare('SELECT high_water_block FROM reading_progress').get()).toMatchObject({
      high_water_block: 40,
    });
  });
});

describe('Bundled sample book', () => {
  function shelf() {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    const run = ({ sql, params }: SqlQuery) => db.prepare(sql).run(...params);
    const list = () =>
      db
        .prepare(SQL_LIST_DOCUMENTS)
        .all()
        .map((row) => mapRowToStoredDocument(row as Record<string, unknown>));
    let compiled: CanonicalDocument;
    let imports = 0;
    let seeds = 0;
    const deps: SampleBookDeps = {
      storage: {
        listDocuments: async () => list(),
        upsertDocument: async (meta) => {
          run(buildUpsertDocumentSql(meta));
          run(buildInitProgressSql(meta.cts_hash));
          if (meta.sample_id) run(buildMarkSampleSql(meta.sample_id, meta.cts_hash));
          return { ok: true };
        },
        upsertDocumentMeta: async (meta) => {
          run(buildUpsertDocumentMetaSql(meta));
          return { ok: true };
        },
      },
      media: {
        ingestEpub: async (bytes) => {
          imports += 1;
          compiled = await compileEpubToCTS(bytes);
          return { ...compiled, opfs_cts_path: `/docs/${compiled.cts_hash}.cts.json` };
        },
        readCanonicalDocument: async () => compiled,
      },
      seed: async () => {
        seeds += 1;
      },
    };
    return { deps, list, run, counts: () => ({ imports, seeds }) };
  }

  it('keeps a single library entry across repeated loads', async () => {
    const { deps, list, counts } = shelf();
    const first = await loadSampleBook(deps);
    expect(await loadSampleBook(deps)).toBe(first);

    expect(list()).toHaveLength(1);
    expect(list()[0].sample_id).toBe(SAMPLE_BOOK_ID);
    expect(counts()).toEqual({ imports: 1, seeds: 1 });
  });

  it('adopts a sample stored before markers existed instead of adding another', async () => {
    const { deps, list, run, counts } = shelf();
    run(
      buildUpsertDocumentSql(
        {
          cts_hash: 'older-specimen',
          title: 'The Glass Archipelago',
          opfs_cts_path: '/docs/older-specimen.cts.json',
          total_blocks: 12,
          shingle_signature: [1, 2],
        },
        1000
      )
    );

    expect(await loadSampleBook(deps)).toBe('older-specimen');
    expect(list()).toHaveLength(1);
    expect(list()[0]).toMatchObject({ sample_id: SAMPLE_BOOK_ID, created_at: 1000 });
    expect(counts()).toEqual({ imports: 0, seeds: 0 });
  });
});

describe('Deleted annotations across a group', () => {
  async function library() {
    const doc = await compileEpubToCTS(buildSampleBookEpub());
    const block = doc.blocks.find((b) => b.kind === 'paragraph')!;
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    const run = ({ sql, params }: SqlQuery) => db.prepare(sql).run(...params);
    const storage = {
      saveAnnotation: async (input: Parameters<typeof buildSaveAnnotationSql>[0]) => {
        run(buildSaveAnnotationSql(input));
        run(buildUpsertResolvedAnchorSql(input));
        return { id: input.id };
      },
      deleteAnnotation: async (id: string) => {
        run(buildDeleteAnnotationSql(id));
        return { ok: true as const };
      },
      restoreAnnotation: async (id: string) => {
        run(buildRestoreAnnotationSql(id));
        return { ok: true as const };
      },
    };
    const wire = {
      id: 'a1',
      doc_hash: doc.cts_hash,
      group_id: 'circle',
      author_id: 'reader-them',
      type: 'comment' as const,
      anchor: extractCtsAnchor(doc, block.block_index, 0, 12)!,
      body_text: 'A private thought',
      created_at: 1,
      hlc: '000000000000001-0001-reader-them',
    };
    const range = {
      local_doc_hash: doc.cts_hash,
      group_id: 'circle',
      start_block: 0,
      end_block: doc.total_blocks,
    };
    const visible = () => {
      const q = buildVisibleAnnotationsSql({
        ...range,
        current_user_id: 'reader-me',
        debrief_mode: true,
      });
      return db.prepare(q.sql).all(...q.params);
    };
    const hotspots = () => {
      const q = buildChapterHotspotsSql(range);
      return db.prepare(q.sql).all(...q.params);
    };
    const receive = (from: typeof wire | ReturnType<typeof toDeletionWire>, own: string[] = []) =>
      applyInboundAnnotation(from, doc, 'circle', own, storage);
    return { storage, wire, visible, hotspots, receive, run };
  }

  it('follows another reader deleting and restoring, without sending the text', async () => {
    const { wire, visible, hotspots, receive } = await library();
    await receive(wire);
    expect(visible()).toHaveLength(1);

    const gone = toDeletionWire(wire);
    expect(gone.body_text).toBeUndefined();
    // The tombstone must carry a fresh HLC strictly greater than the note's own,
    // or the server's LWW guard cannot order the delete against stale retries.
    expect(gone.hlc).toBeTypeOf('string');
    expect(gone.hlc! > wire.hlc).toBe(true);
    await receive(gone);
    expect(visible()).toHaveLength(0);
    expect(hotspots()).toHaveLength(0);

    await receive(wire);
    expect(visible()).toHaveLength(1);
  });

  it('keeps a deletion made here when the server still has the original', async () => {
    const { storage, wire, visible, receive, run } = await library();
    await receive(wire, ['reader-them']);
    await storage.deleteAnnotation(wire.id);
    buildPurgeAnnotationSql(wire.id).forEach(run);

    await receive(wire, ['reader-them']);
    expect(visible()).toHaveLength(0);
  });
});

const lockError = () =>
  Object.assign(
    new Error("Failed to execute 'createSyncAccessHandle': Access Handles cannot be created."),
    { name: 'NoModificationAllowedError' }
  );

/** A stand-in for the SQLite module whose saved file outlives every connection. */
function fakeSqlite(onFirstSavedOpen?: Parameters<typeof createStorageSession>[1]) {
  const disk = new DatabaseSync(':memory:');
  const state = { locks: 0, failure: lockError as () => Error, paused: false, events: [] as string[] };
  const takeLock = () => {
    if (state.locks > 0) {
      state.locks -= 1;
      throw state.failure();
    }
    state.paused = false;
  };
  const connection = (db: DatabaseSync, name: string) => ({
    exec: (query: string | { sql: string; bind?: never[]; returnValue?: string }) => {
      if (typeof query === 'string') return db.exec(query);
      const statement = db.prepare(query.sql);
      const bind = query.bind ?? [];
      return query.returnValue ? statement.all(...bind) : statement.run(...bind);
    },
    transaction: (work: () => void) => work(),
    close: () => void state.events.push(`close ${name}`),
  });
  const pool = {
    OpfsSAHPoolDb: function () {
      return connection(disk, 'saved');
    },
    isPaused: () => state.paused,
    pauseVfs: () => {
      state.paused = true;
      state.events.push('pause');
    },
    unpauseVfs: async () => takeLock(),
    removeVfs: vi.fn(),
  };
  const install = vi.fn(async (_options: Record<string, unknown>) => {
    takeLock();
    return pool;
  });
  const sleeps: number[] = [];
  const load = vi.fn(
    async () =>
      ({
        installOpfsSAHPoolVfs: install,
        oo1: {
          DB: function () {
            return connection(new DatabaseSync(':memory:'), 'temporary');
          },
        },
      }) as never
  );
  const session = createStorageSession(load, {
    ...onFirstSavedOpen,
    sleep: async (ms) => void sleeps.push(ms),
  });
  const titles = (db: DatabaseSync = disk) =>
    db.prepare('SELECT title FROM documents').all().map((row) => row.title);
  return { disk, state, pool, install, load, sleeps, session, titles };
}

const insertBook = (title: string) =>
  `INSERT INTO documents (cts_hash, title, opfs_cts_path, total_blocks, shingle_signature, created_at)
   VALUES ('${title}', '${title}', '/x', 1, '[]', 0)`;

describe('Storage session and OPFS locks', () => {
  it('shares one opening between concurrent callers', async () => {
    const { session, install, load } = fakeSqlite();
    const [a, , b] = await Promise.all([
      session.init(),
      session.database(),
      session.init(),
      session.database(),
    ]);
    expect(a).toEqual({ storageMode: 'opfs' });
    expect(b).toEqual(a);
    expect(load).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('retries a passing lock without touching saved data', async () => {
    const { session, state, install, sleeps, disk, pool, titles } = fakeSqlite();
    disk.exec(SCHEMA_MIGRATION_SQL);
    disk.exec(insertBook('Kept'));
    state.locks = 2;

    await expect(session.init()).resolves.toEqual({ storageMode: 'opfs' });
    expect(install).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual(LOCK_RETRY_DELAYS_MS.slice(0, 2));
    expect(titles()).toEqual(['Kept']);
    expect(pool.removeVfs).not.toHaveBeenCalled();
    const options = install.mock.calls[0][0];
    // The library deletes the pool on a failed start unless told to keep it.
    expect(options.preserveOnInitFailure).toBe(true);
    expect(options.forceReinitIfPreviouslyFailed).toBe(true);
    expect(options.clearOnInit).toBeUndefined();
  });

  it('reports a held lock, then takes the saved library on retry', async () => {
    const { session, state, install, disk, titles } = fakeSqlite();
    disk.exec(SCHEMA_MIGRATION_SQL);
    disk.exec(insertBook('Kept'));
    state.locks = Infinity;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(session.init()).resolves.toEqual({
      storageMode: 'memory',
      storageReason: 'locked_by_another_tab',
    });
    expect(install).toHaveBeenCalledTimes(LOCK_RETRY_DELAYS_MS.length + 1);
    (await session.database()).exec(insertBook('Temporary'));

    state.locks = 0;
    await expect(session.retry()).resolves.toEqual({ storageMode: 'opfs' });
    expect(state.events).toContain('close temporary');
    expect(titles()).toEqual(['Kept']);
    vi.restoreAllMocks();
  });

  it('does not retry other failures, and says storage is unavailable', async () => {
    const { session, state, install } = fakeSqlite();
    state.locks = Infinity;
    state.failure = () => new Error('Missing required OPFS APIs.');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(session.init()).resolves.toEqual({
      storageMode: 'memory',
      storageReason: 'opfs_unavailable',
    });
    expect(install).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('closes before pausing, and reopens the same pool afterwards', async () => {
    const { session, state, install, titles } = fakeSqlite();
    await session.init();
    await session.release();
    expect(state.events).toEqual(['close saved', 'pause']);

    (await session.database()).exec(insertBook('After'));
    expect(install).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(['After']);
  });

  it('refuses a write when the released library is now held elsewhere', async () => {
    const { session, state } = fakeSqlite();
    await session.init();
    await session.release();
    state.locks = Infinity;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(session.database()).rejects.toThrow('not saved');
    await expect(session.init()).resolves.toMatchObject({ storageMode: 'memory' });
    vi.restoreAllMocks();
  });

  it('lets a call waiting on the first opening finish before releasing', async () => {
    const { session, titles } = fakeSqlite();
    const write = session.database().then((db) => db.exec(insertBook('Early')));
    await Promise.all([write, session.release()]);
    expect(titles()).toEqual(['Early']);
  });
});

describe('Storage lifecycle across pages and tabs', () => {
  afterEach(() => vi.useRealTimers());

  function setup(status: StorageStatus) {
    const log: string[] = [];
    const client = {
      lastStatus: () => status,
      init: vi.fn(async () => status),
      retryStorage: vi.fn(async () => status),
      releaseStorage: vi.fn(async () => void log.push('release')),
      dispose: vi.fn(() => void log.push('dispose')),
    };
    const page = new EventTarget();
    page.addEventListener(BEFORE_STORAGE_RELEASE, () => log.push('flush'));
    const channel: ChannelLike & { sent: unknown[] } = {
      sent: [],
      postMessage: (message) => void channel.sent.push(message),
      onmessage: null,
      close: () => {},
    };
    attachStorageLifecycle(client, page, channel);
    const turn = (type: 'pagehide' | 'pageshow', persisted: boolean) =>
      page.dispatchEvent(Object.assign(new Event(type), { persisted }));
    return { client, channel, log, turn };
  }

  it('sends pending writes, releases, then terminates an unloading page', async () => {
    const { log, channel, turn } = setup({ storageMode: 'opfs' });
    turn('pagehide', false);
    await Promise.resolve();
    expect(log).toEqual(['flush', 'release', 'dispose']);
    expect(channel.sent).toEqual(['released']);
  });

  it('keeps the worker of a page held for Back, and reopens on return', async () => {
    const { client, turn } = setup({ storageMode: 'opfs' });
    turn('pagehide', true);
    await Promise.resolve();
    expect(client.dispose).not.toHaveBeenCalled();
    turn('pageshow', true);
    expect(client.init).toHaveBeenCalledTimes(1);
  });

  it('has a locked-out tab claim storage once the owner lets go', () => {
    vi.useFakeTimers();
    const waiting = setup({ storageMode: 'memory', storageReason: 'locked_by_another_tab' });
    waiting.channel.onmessage!({ data: 'released' } as MessageEvent);
    expect(waiting.client.retryStorage).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(waiting.client.retryStorage).toHaveBeenCalledTimes(1);

    const owner = setup({ storageMode: 'opfs' });
    owner.channel.onmessage!({ data: 'released' } as MessageEvent);
    vi.runAllTimers();
    expect(owner.client.retryStorage).not.toHaveBeenCalled();
  });

  it('terminates the worker, fails pending calls and starts no other one', async () => {
    const worker = Object.assign(new MockWorker(), { terminate: vi.fn() });
    const create = vi.fn(() => worker);
    const client = createStorageClient(new WorkerRpcClient<StorageRpcMap>(create));
    const pending = client.init();
    client.dispose();

    await expect(pending).rejects.toThrow('shut down');
    await expect(client.init()).rejects.toThrow('shut down');
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('Startup sweep of hidden annotations', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Three records: one kept, one deleted with audio, one deleted without. */
  function seed(disk: DatabaseSync) {
    disk.exec(SCHEMA_MIGRATION_SQL);
    for (const [id, audio] of [
      ['kept', '/audio/kept.opus'],
      ['gone-voice', '/audio/gone-voice.opus'],
      ['gone-note', null],
    ]) {
      disk
        .prepare(
          `INSERT INTO annotations (id, doc_hash, group_id, author_id, type, source_cts_hash,
             block_index, start_offset, end_offset, relative_progress, exact, prefix, suffix,
             audio_opfs_path, created_at)
           VALUES (?, 'd', 'g', 'u', 'voice', 'd', 0, 0, 1, 0, 'x', '', '', ?, 0)`
        )
        .run(id, audio);
      disk
        .prepare(
          `INSERT INTO local_resolved_anchors (annotation_id, local_doc_hash, local_block_index,
             local_start_offset, local_end_offset, resolution_status)
           VALUES (?, 'd', 0, 0, 1, 'exact')`
        )
        .run(id);
    }
    for (const id of ['gone-voice', 'gone-note']) {
      const q = buildDeleteAnnotationSql(id);
      disk.prepare(q.sql).run(...q.params);
    }
  }

  const ids = (disk: DatabaseSync, table: string, column: string) =>
    disk
      .prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`)
      .all()
      .map((row) => row.id);

  function setup(removeFile: (path: string) => Promise<void>) {
    const fake = fakeSqlite({
      onFirstSavedOpen: (db) => purgeHiddenAnnotations(db, removeFile),
    });
    seed(fake.disk);
    return fake;
  }

  it('purges them on boot and keeps the tombstones', async () => {
    const removeFile = vi.fn(async (_path: string) => {});
    const { session, disk } = setup(removeFile);
    await session.init();

    expect(removeFile.mock.calls).toEqual([['/audio/gone-voice.opus']]);
    expect(ids(disk, 'annotations', 'id')).toEqual(['kept']);
    expect(ids(disk, 'local_resolved_anchors', 'annotation_id')).toEqual(['kept']);
    expect(ids(disk, 'deleted_annotations', 'annotation_id')).toEqual([
      'gone-note',
      'gone-voice',
    ]);
  });

  it('treats audio that is already gone as removed', async () => {
    const { session, disk } = setup(async () => {
      throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
    });
    await session.init();
    expect(ids(disk, 'annotations', 'id')).toEqual(['kept']);
  });

  it('keeps the row when audio cannot be removed, and still starts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { session, disk } = setup(async () => {
      throw new Error('busy');
    });
    await expect(session.init()).resolves.toEqual({ storageMode: 'opfs' });
    expect(ids(disk, 'annotations', 'id')).toEqual(['gone-voice', 'kept']);
  });

  it('starts even when the whole sweep fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { session } = fakeSqlite({
      onFirstSavedOpen: async () => {
        throw new Error('broken');
      },
    });
    await expect(session.init()).resolves.toEqual({ storageMode: 'opfs' });
  });

  it('never runs on a temporary database, nor again on reopening', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sweep = vi.fn(async () => {});
    const { session, state } = fakeSqlite({ onFirstSavedOpen: sweep });
    state.locks = Infinity;
    await session.init();
    expect(sweep).not.toHaveBeenCalled();

    state.locks = 0;
    await session.retry();
    await session.release();
    await session.init();
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});

describe('Document metadata and reading stats', () => {
  function shelfWithDoc(hash = 'meta_doc') {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    execQuery(
      db,
      buildUpsertDocumentSql(
        {
          cts_hash: hash,
          title: 'Meta Book',
          opfs_cts_path: `/docs/${hash}.cts.json`,
          total_blocks: 50,
          shingle_signature: [1],
        },
        1000
      )
    );
    execQuery(db, buildInitProgressSql(hash, 1000));
    return db;
  }

  const listed = (db: InstanceType<typeof DatabaseSync>, hash: string) =>
    mapRowToStoredDocument(
      allQuery(db, { sql: SQL_LIST_DOCUMENTS, params: [] }).find((row) => row.cts_hash === hash)!
    );

  it('upserts EPUB facts without touching progress fields', () => {
    const db = shelfWithDoc();
    execQuery(db, buildUpdateReadingStatsSql({ cts_hash: 'meta_doc', progress_pct: 42, now: 2000 }));

    execQuery(
      db,
      buildUpsertDocumentMetaSql({
        cts_hash: 'meta_doc',
        author: 'First Author',
        language: 'en',
        cover_asset_id: 'img_0',
      })
    );
    expect(listed(db, 'meta_doc')).toMatchObject({
      author: 'First Author',
      language: 'en',
      cover_asset_id: 'img_0',
      progress_pct: 42,
      last_opened_at: 2000,
    });

    // A later import with fewer facts clears those facts, but keeps the reader's stats.
    execQuery(db, buildUpsertDocumentMetaSql({ cts_hash: 'meta_doc', author: 'Second' }));
    expect(listed(db, 'meta_doc')).toMatchObject({
      author: 'Second',
      language: null,
      cover_asset_id: null,
      progress_pct: 42,
      last_opened_at: 2000,
    });
  });

  it('sets finished_at once, the first time progress reaches the finish mark', () => {
    const db = shelfWithDoc();
    const stats = (progress_pct: number, now: number) =>
      execQuery(db, buildUpdateReadingStatsSql({ cts_hash: 'meta_doc', progress_pct, now }));

    stats(50, 2000);
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 50, finished_at: null });

    stats(99.6, 3000);
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 99.6, finished_at: 3000 });

    stats(60, 4000);
    expect(listed(db, 'meta_doc')).toMatchObject({
      progress_pct: 60,
      finished_at: 3000,
      last_opened_at: 4000,
    });
  });

  it('clamps the percent to 0..100 and treats NaN as 0', () => {
    const db = shelfWithDoc();
    const stats = (progress_pct: number) =>
      execQuery(db, buildUpdateReadingStatsSql({ cts_hash: 'meta_doc', progress_pct, now: 1 }));

    stats(140);
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 100, finished_at: 1 });
    stats(-5);
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 0, finished_at: 1 });
    stats(Number.NaN);
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 0 });
  });

  it('touchOpened records the open time and keeps progress', () => {
    const db = shelfWithDoc();
    execQuery(db, buildUpdateReadingStatsSql({ cts_hash: 'meta_doc', progress_pct: 10, now: 1 }));
    execQuery(db, buildTouchOpenedSql('meta_doc', 9000));
    expect(listed(db, 'meta_doc')).toMatchObject({ progress_pct: 10, last_opened_at: 9000 });
  });

  it('list join returns nulls for a book without metadata', () => {
    const db = shelfWithDoc();
    expect(listed(db, 'meta_doc')).toMatchObject({
      author: null,
      language: null,
      cover_asset_id: null,
      progress_pct: null,
      finished_at: null,
      last_opened_at: null,
    });
  });

  it('lists books whose metadata is missing or empty for backfill', () => {
    const db = shelfWithDoc('no_row');
    for (const hash of ['has_meta', 'stats_only']) {
      execQuery(
        db,
        buildUpsertDocumentSql(
          { cts_hash: hash, title: hash, opfs_cts_path: `/docs/${hash}.cts.json`, total_blocks: 1, shingle_signature: [] },
          2000
        )
      );
    }
    execQuery(db, buildUpsertDocumentMetaSql({ cts_hash: 'has_meta', author: 'Someone' }));
    execQuery(db, buildTouchOpenedSql('stats_only', 3000));

    const missing = allQuery(db, { sql: SQL_LIST_DOCUMENTS_MISSING_META, params: [] }).map(
      (row) => row.cts_hash
    );
    expect(missing.sort()).toEqual(['no_row', 'stats_only']);
  });
});

describe('Removing a book', () => {
  const TABLES = [
    'documents',
    'reading_progress',
    'reading_position',
    'sample_books',
    'document_meta',
    'annotations',
    'local_resolved_anchors',
    'deleted_annotations',
    'deleted_documents',
  ];

  function setupLibrary() {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    const run = (q: SqlQuery) => execQuery(db, q);
    const seed = (hash: string) => {
      run(
        buildUpsertDocumentSql(
          {
            cts_hash: hash,
            title: `Book ${hash}`,
            opfs_cts_path: `/docs/${hash}.cts.json`,
            total_blocks: 10,
            shingle_signature: [1],
          },
          1000
        )
      );
      run(buildInitProgressSql(hash, 1000));
      run(buildUpdateProgressSql({ cts_hash: hash, high_water_block: 2, high_water_offset: 3 }, 1000));
      run(buildSavePositionSql({ cts_hash: hash, chapter_index: 0, block_index: 2, chapter_ratio: 0.1 }, 1000));
      run(buildMarkSampleSql(`sample-${hash}`, hash));
      run(buildUpsertDocumentMetaSql({ cts_hash: hash, author: 'Someone', language: 'en' }));
      const annotation = {
        id: `ann-${hash}`,
        doc_hash: hash,
        group_id: 'circle',
        author_id: 'reader-a',
        type: 'voice' as const,
        anchor: {
          source_cts_hash: hash,
          block_index: 1,
          start_offset: 0,
          end_offset: 4,
          relative_progress: 0.1,
          exact: 'text',
          prefix: '',
          suffix: '',
        },
        audio_opfs_path: `/audio/ann-${hash}.opus`,
        created_at: 1000,
      };
      run(buildSaveAnnotationSql(annotation));
      run(buildUpsertResolvedAnchorSql(annotation));
      run(buildDeleteAnnotationSql(`ann-${hash}`, 1000));
    };
    const listed = () =>
      (db.prepare(SQL_LIST_DOCUMENTS).all() as Array<{ cts_hash: string }>).map((r) => r.cts_hash);
    const purge = (hash: string) => {
      for (const q of buildPurgeDocumentSqls(hash)) run(q);
    };
    const rowCounts = (hash: string) => {
      const counts: Record<string, number> = {};
      for (const table of TABLES) {
        const column =
          table === 'annotations'
            ? 'doc_hash'
            : table === 'local_resolved_anchors'
              ? 'local_doc_hash'
              : table === 'deleted_annotations'
                ? null
                : 'cts_hash';
        const sql = column
          ? `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`
          : `SELECT COUNT(*) AS n FROM ${table} WHERE annotation_id = ?`;
        const param = column ? hash : `ann-${hash}`;
        counts[table] = (db.prepare(sql).get(param) as { n: number }).n;
      }
      return counts;
    };
    return { db, run, seed, listed, purge, rowCounts };
  }

  const ALL_ZERO = Object.fromEntries(TABLES.map((t) => [t, 0]));
  const ONE_EACH = {
    documents: 1,
    reading_progress: 1,
    reading_position: 1,
    sample_books: 1,
    document_meta: 1,
    annotations: 1,
    local_resolved_anchors: 1,
    deleted_annotations: 1,
    deleted_documents: 0,
  };

  it('hides a removed book from the list until it is restored', () => {
    const { run, seed, listed } = setupLibrary();
    seed('a');
    seed('b');
    run(buildDeleteDocumentSql('a', 2000));
    expect(listed()).toEqual(['b']);

    run(buildRestoreDocumentSql('a'));
    expect(listed().sort()).toEqual(['a', 'b']);
  });

  it('lists tombstones for the boot sweep, oldest first', () => {
    const { db, run, seed } = setupLibrary();
    seed('a');
    seed('b');
    run(buildDeleteDocumentSql('b', 3000));
    run(buildDeleteDocumentSql('a', 2000));
    const rows = db.prepare(SQL_LIST_DELETED_DOCUMENTS).all() as Array<{ cts_hash: string }>;
    expect(rows.map((r) => r.cts_hash)).toEqual(['a', 'b']);
  });

  it('purges every row of one book and leaves another book intact', () => {
    const { run, seed, purge, rowCounts } = setupLibrary();
    seed('a');
    seed('b');
    run(buildDeleteDocumentSql('a', 2000));
    purge('a');

    expect(rowCounts('a')).toEqual({ ...ALL_ZERO, deleted_annotations: 1 });
    expect(rowCounts('b')).toEqual(ONE_EACH);
  });

  it('keeps annotation tombstones so a re-imported book cannot resurrect deleted notes', () => {
    const { db, run, seed, purge } = setupLibrary();
    seed('a');
    run(buildDeleteDocumentSql('a', 2000));
    purge('a');
    const left = db.prepare('SELECT COUNT(*) AS n FROM deleted_annotations').get() as { n: number };
    expect(left.n).toBe(1);
  });

  it('does nothing to a book that has no tombstone', () => {
    const { seed, purge, rowCounts } = setupLibrary();
    seed('a');
    purge('a');
    expect(rowCounts('a')).toEqual(ONE_EACH);
  });

  it('a re-import clears the tombstone, so a purge that is still queued does nothing', () => {
    const { db, run, seed, purge, rowCounts, listed } = setupLibrary();
    seed('a');
    run(buildDeleteDocumentSql('a', 2000));

    run(buildClearDocumentTombstoneSql('a'));
    run(
      buildUpsertDocumentSql(
        {
          cts_hash: 'a',
          title: 'Book a (again)',
          opfs_cts_path: '/docs/a.cts.json',
          total_blocks: 10,
          shingle_signature: [1],
        },
        3000
      )
    );
    purge('a');

    expect(listed()).toEqual(['a']);
    expect(rowCounts('a')).toEqual({ ...ONE_EACH, deleted_documents: 0 });
    const title = db.prepare('SELECT title FROM documents WHERE cts_hash = ?').get('a') as {
      title: string;
    };
    expect(title.title).toBe('Book a (again)');
  });

  it('returns the voice audio paths of the book, and skips memos without audio', () => {
    const { db, run, seed } = setupLibrary();
    seed('a');
    seed('b');
    run({
      sql: 'UPDATE annotations SET audio_opfs_path = NULL WHERE id = ?',
      params: ['ann-b'],
    });
    const q = buildListDocumentAudioPathsSql('a');
    const rows = db.prepare(q.sql).all(...q.params) as Array<{ audio_opfs_path: string }>;
    expect(rows.map((r) => r.audio_opfs_path)).toEqual(['/audio/ann-a.opus']);

    const none = buildListDocumentAudioPathsSql('b');
    expect(db.prepare(none.sql).all(...none.params)).toEqual([]);
  });
});

describe('Notebook queries share the Spoiler Shield per book', () => {
  function setupShelf() {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    // Book A: reader is far ahead (block 50). Book B: reader is barely started (block 2).
    const books: Array<[string, string, string | null, number]> = [
      ['doc_a', 'Alpha Quest', 'Zed Writer', 50],
      ['doc_b', 'Beta Tales', null, 2],
    ];
    for (const [hash, title, author, hw] of books) {
      execQuery(
        db,
        buildUpsertDocumentSql(
          {
            cts_hash: hash,
            title,
            opfs_cts_path: `/docs/${hash}.cts.json`,
            total_blocks: 100,
            shingle_signature: [],
          },
          1000
        )
      );
      if (author) execQuery(db, buildUpsertDocumentMetaSql({ cts_hash: hash, author }));
      execQuery(db, buildInitProgressSql(hash, 1000));
      execQuery(
        db,
        buildUpdateProgressSql({ cts_hash: hash, high_water_block: hw, high_water_offset: 0 })
      );
    }

    const insertNote = (
      id: string,
      docHash: string,
      authorId: string,
      block: number,
      createdAt: number,
      type: 'comment' | 'highlight' = 'comment'
    ) => {
      const input = {
        id,
        doc_hash: docHash,
        group_id: 'group-1',
        author_id: authorId,
        type,
        anchor: {
          source_cts_hash: docHash,
          block_index: block,
          start_offset: 0,
          end_offset: 10,
          relative_progress: block / 100,
          exact: `quote ${id}`,
          prefix: '',
          suffix: '',
        },
        body_text: type === 'comment' ? `Body ${id}` : undefined,
        created_at: createdAt,
      };
      execQuery(db, buildSaveAnnotationSql(input));
      execQuery(db, buildUpsertResolvedAnchorSql(input));
    };

    insertNote('a-friend-early', 'doc_a', 'friend-1', 10, 3000); // A: read past -> visible
    insertNote('a-friend-ahead', 'doc_a', 'friend-1', 80, 4000); // A: ahead -> hidden
    insertNote('a-me-ahead', 'doc_a', 'me', 90, 5000); // own -> visible
    insertNote('b-friend-early', 'doc_b', 'friend-1', 10, 6000); // B: block 10 > hw 2 -> hidden
    insertNote('b-friend-start', 'doc_b', 'friend-1', 1, 7000); // B: read past -> visible
    insertNote('b-me', 'doc_b', 'me', 0, 1000, 'highlight'); // own -> visible

    return { db, insertNote };
  }

  it('shields all-notes per book: the same block is hidden in one book and shown in another', () => {
    const { db } = setupShelf();
    const rows = allQuery(db, buildAllNotesSql({ viewer_ids: ['me'] })).map(
      mapRowToNotebookAnnotation
    );
    const ids = rows.map((r) => r.id);
    expect(ids).toContain('a-friend-early');
    expect(ids).toContain('b-friend-start');
    expect(ids).not.toContain('a-friend-ahead');
    expect(ids).not.toContain('b-friend-early');
    expect(ids).toContain('a-me-ahead');
    expect(ids).toContain('b-me');
  });

  it('orders all notes newest first and carries the book title and author', () => {
    const { db } = setupShelf();
    const rows = allQuery(db, buildAllNotesSql({ viewer_ids: ['me'] })).map(
      mapRowToNotebookAnnotation
    );
    expect(rows.map((r) => r.id)).toEqual(['b-friend-start', 'a-me-ahead', 'a-friend-early', 'b-me']);
    const alpha = rows.find((r) => r.id === 'a-friend-early');
    expect(alpha?.doc_title).toBe('Alpha Quest');
    expect(alpha?.doc_author).toBe('Zed Writer');
    expect(rows.find((r) => r.id === 'b-me')?.doc_author).toBeNull();
  });

  it('shows every note in debrief mode and never hides the viewer own notes', () => {
    const { db } = setupShelf();
    const debrief = allQuery(db, buildAllNotesSql({ viewer_ids: ['me'], debrief: true }));
    expect(debrief).toHaveLength(6);

    // Own notes stay visible under the shield even with a different primary id on this device.
    const otherDevice = allQuery(db, buildAllNotesSql({ viewer_ids: ['someone-else', 'me'] }));
    expect(otherDevice.map((r) => r.id)).toContain('a-me-ahead');
  });

  it('excludes deleted notes and books removed from the shelf', () => {
    const { db } = setupShelf();
    execQuery(db, buildDeleteAnnotationSql('a-friend-early', 9000));
    execQuery(db, buildDeleteDocumentSql('doc_b', 9000));

    const ids = allQuery(db, buildAllNotesSql({ viewer_ids: ['me'], debrief: true })).map(
      (r) => r.id
    );
    // Debrief shows the hidden friend note in doc_a; the deleted note and the removed book are gone.
    expect(ids).toEqual(['a-me-ahead', 'a-friend-ahead']);
  });

  it('counts the notes the shield hides, per book, excluding the viewer own', () => {
    const { db } = setupShelf();
    const hidden = (doc: string) =>
      (
        allQuery(db, buildHiddenCountSql({ local_doc_hash: doc, viewer_ids: ['me'] }))[0] as {
          hidden_count: number;
        }
      ).hidden_count;
    expect(hidden('doc_a')).toBe(1); // a-friend-ahead
    expect(hidden('doc_b')).toBe(1); // b-friend-early
  });

  it('counts visible notes per book for the library chips, omitting books with none', () => {
    const { db, insertNote } = setupShelf();
    insertNote('a-friend-second', 'doc_a', 'friend-1', 20, 8000);
    const counts = Object.fromEntries(
      allQuery(db, buildVisibleCountsByDocSql({ viewer_ids: ['me'] })).map((r) => [
        r.local_doc_hash as string,
        Number(r.note_count),
      ])
    );
    expect(counts).toEqual({ doc_a: 3, doc_b: 2 });
  });

  it('returns the per-book notebook in reading order, shielded by that book progress', () => {
    const { db } = setupShelf();
    const ids = allQuery(
      db,
      buildBookNotebookSql({ local_doc_hash: 'doc_b', viewer_ids: ['me'] })
    ).map((r) => r.id);
    expect(ids).toEqual(['b-me', 'b-friend-start']);
  });
});

describe('Phase 1 Local-First Core (Migrations, Outbox, Cursors, FTS5)', () => {
  it('upgrades a v1 annotations table via runSchemaMigrations to user_version = 2', () => {
    const db = new DatabaseSync(':memory:');
    // Simulate a legacy v1 database without the new columns
    db.exec(`
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        doc_hash TEXT NOT NULL,
        group_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        type TEXT,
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
      PRAGMA user_version = 1;
    `);

    runSchemaMigrations({
      exec(arg: unknown) {
        if (typeof arg === 'string') {
          db.exec(arg);
          return db;
        }
        const opts = arg as { sql: string; bind?: unknown[]; returnValue?: string };
        const stmt = db.prepare(opts.sql);
        const params = (opts.bind ?? []) as never[];
        if (opts.returnValue === 'resultRows') {
          return stmt.all(...params);
        }
        stmt.run(...params);
        return db;
      },
    });

    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(versionRow.user_version).toBe(CURRENT_SCHEMA_VERSION);

    const cols = db.prepare('PRAGMA table_info(annotations)').all() as Array<{ name: string }>;
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain('parent_id');
    expect(colNames).toContain('hlc');
    expect(colNames).toContain('reactions_json');
    expect(colNames).toContain('transcript_text');
    expect(colNames).toContain('unlock_at_block');
  });

  it('enqueues, drains, and backs off failed outbox entries', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    const docQ = buildUpsertDocumentSql({
      cts_hash: 'doc-ob',
      title: 'Outbox Book',
      opfs_cts_path: '/docs/doc-ob.cts.json',
      total_blocks: 5,
      shingle_signature: [1, 2],
    });
    execQuery(db, docQ);

    const annQ = buildSaveAnnotationSql({
      id: 'ann-ob-1',
      doc_hash: 'doc-ob',
      group_id: 'grp-ob',
      author_id: 'me',
      type: 'comment',
      anchor: {
        source_cts_hash: 'doc-ob',
        block_index: 1,
        start_offset: 0,
        end_offset: 5,
        relative_progress: 0.2,
        exact: 'hello',
        prefix: '',
        suffix: '',
      },
      body_text: 'offline note',
      created_at: 1000,
    });
    execQuery(db, annQ);

    execQuery(
      db,
      buildEnqueueOutboxSql(
        {
          id: 'upsert:ann-ob-1',
          group_id: 'grp-ob',
          annotation_id: 'ann-ob-1',
          op_type: 'upsert',
          payload_json: JSON.stringify({ id: 'ann-ob-1', doc_hash: 'doc-ob', author_id: 'me' }),
        },
        'upsert:ann-ob-1',
        1000
      )
    );

    const storageAdapter = {
      async listDueOutbox(input: { group_id: string; now?: number }) {
        return allQuery(db, buildListDueOutboxSql(input.group_id, input.now ?? 1000)).map((r) => ({
          id: String(r.id),
          group_id: String(r.group_id),
          annotation_id: String(r.annotation_id),
          op_type: r.op_type as 'upsert' | 'delete',
          payload_json: String(r.payload_json),
          attempts: Number(r.attempts),
          next_retry_at: Number(r.next_retry_at),
          created_at: Number(r.created_at),
          enqueue_seq: Number(r.enqueue_seq ?? 0),
        }));
      },
      async ackOutbox(input: { id: string; annotation_id: string }) {
        execQuery(db, buildAckOutboxSql(input.id));
        execQuery(db, buildMarkAnnotationSyncedSql(input.annotation_id));
        return { ok: true as const };
      },
      async failOutbox(input: { id: string; next_retry_at: number }) {
        execQuery(db, buildFailOutboxSql(input.id, input.next_retry_at));
        return { ok: true as const };
      },
    };

    // First attempt fails -> backed off
    const failRes = await drainGroupOutbox({
      groupId: 'grp-ob',
      storage: storageAdapter,
      media: { readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }) },
      pushAnnotation: async () => {
        throw new Error('offline');
      },
      uploadBlob: async () => ({ ok: true, key: 'k', url: 'u' }),
      now: () => 2000,
    });
    expect(failRes).toEqual({ sent: 0, failed: 1 });
    // Not due immediately at t=2500
    expect(await storageAdapter.listDueOutbox({ group_id: 'grp-ob', now: 2500 })).toHaveLength(0);
    // Due at t=3000 -> succeeds and marks synced
    const okRes = await drainGroupOutbox({
      groupId: 'grp-ob',
      storage: storageAdapter,
      media: { readAudioBlob: async () => ({ buffer: new ArrayBuffer(0) }) },
      pushAnnotation: async () => ({ ok: true, id: 'ann-ob-1' }),
      uploadBlob: async () => ({ ok: true, key: 'k', url: 'u' }),
      now: () => 3000,
    });
    expect(okRes).toEqual({ sent: 1, failed: 0 });
    const row = db.prepare('SELECT sync_status FROM annotations WHERE id = ?').get('ann-ob-1') as {
      sync_status: string;
    };
    expect(row.sync_status).toBe('synced');
  });

  it('orders the outbox by enqueue_seq: re-enqueueing the same op moves it last', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    const enqueue = (id: string, op: 'upsert' | 'delete', at: number) =>
      execQuery(
        db,
        buildEnqueueOutboxSql(
          {
            id,
            group_id: 'grp-seq',
            annotation_id: 'ann-seq',
            op_type: op,
            payload_json: JSON.stringify({ id: 'ann-seq', deleted_at: op === 'delete' ? at : undefined }),
          },
          id,
          at
        )
      );
    const due = () =>
      allQuery(db, buildListDueOutboxSql('grp-seq', 10_000)).map(mapRowToOutboxEntry);

    // All three intents share a created_at; enqueue order must decide.
    enqueue('upsert:ann-seq', 'upsert', 1000);
    enqueue('del:ann-seq', 'delete', 1000);
    enqueue('upsert:ann-seq', 'upsert', 1000); // undo-restore re-enqueues the upsert

    const rows = due();
    expect(rows.map((r) => r.id)).toEqual(['del:ann-seq', 'upsert:ann-seq']);
    expect(rows[0].enqueue_seq).toBeLessThan(rows[1].enqueue_seq);
    expect(rows.every((r) => r.created_at === 1000)).toBe(true);
  });

  it('backfills enqueue_seq on a legacy sync_outbox without the column', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE sync_outbox (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        annotation_id TEXT NOT NULL,
        op_type TEXT CHECK(op_type IN ('upsert', 'delete')) NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO sync_outbox (id, group_id, annotation_id, op_type, payload_json, attempts, next_retry_at, created_at) VALUES
        ('upsert:ann-old', 'grp-old', 'ann-old', 'upsert', '{}', 0, 0, 1000),
        ('del:ann-old', 'grp-old', 'ann-old', 'delete', '{}', 0, 0, 1000),
        ('upsert:ann-two', 'grp-old', 'ann-two', 'upsert', '{}', 0, 0, 900);
      PRAGMA user_version = 6;
    `);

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

    const cols = db.prepare('PRAGMA table_info(sync_outbox)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain('enqueue_seq');

    const due = allQuery(db, buildListDueOutboxSql('grp-old', 10_000)).map(mapRowToOutboxEntry);
    // Backfilled in the old (created_at, id) order, with distinct seqs:
    // ann-two (900), del:ann-old (1000, id first), upsert:ann-old (1000).
    expect(due.map((r) => r.id)).toEqual(['upsert:ann-two', 'del:ann-old', 'upsert:ann-old']);
    expect(due.map((r) => r.enqueue_seq)).toEqual([1, 2, 3]);

    // A fresh enqueue after migration sorts strictly after the backfilled rows.
    execQuery(
      db,
      buildEnqueueOutboxSql(
        {
          id: 'del:ann-two',
          group_id: 'grp-old',
          annotation_id: 'ann-two',
          op_type: 'delete',
          payload_json: '{}',
        },
        'del:ann-two',
        1000
      )
    );
    const after = allQuery(db, buildListDueOutboxSql('grp-old', 10_000)).map(mapRowToOutboxEntry);
    expect(after.map((r) => r.id)).toEqual([
      'upsert:ann-two',
      'del:ann-old',
      'upsert:ann-old',
      'del:ann-two',
    ]);
  });

  it('detects a pending local delete for one annotation', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    execQuery(
      db,
      buildEnqueueOutboxSql(
        {
          id: 'del:ann-pending',
          group_id: 'grp-pending',
          annotation_id: 'ann-pending',
          op_type: 'delete',
          payload_json: '{}',
        },
        'del:ann-pending',
        1000
      )
    );
    execQuery(
      db,
      buildEnqueueOutboxSql(
        {
          id: 'upsert:ann-pending',
          group_id: 'grp-pending',
          annotation_id: 'ann-pending',
          op_type: 'upsert',
          payload_json: '{}',
        },
        'upsert:ann-pending',
        1000
      )
    );
    const q = buildHasPendingDeleteSql('ann-pending');
    expect(allQuery(db, q).length).toBe(1);
    expect(allQuery(db, buildHasPendingDeleteSql('ann-missing')).length).toBe(0);
  });

  it('persists monotonic sync cursors and indexes/searches FTS5 blocks and notes', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    execQuery(db, buildSetSyncCursorSql('grp-1', 5, 100));
    execQuery(db, buildSetSyncCursorSql('grp-1', 3, 200));
    const cursorRow = allQuery(db, buildGetSyncCursorSql('grp-1'))[0] as { last_seq: number };
    expect(cursorRow.last_seq).toBe(5);

    execQuery(
      db,
      buildUpsertDocumentSql({
        cts_hash: 'fts-doc',
        title: 'Moby Dick',
        opfs_cts_path: '/docs/fts.cts.json',
        total_blocks: 3,
        shingle_signature: [1],
      })
    );
    execQuery(db, buildInsertBlockFtsSql('fts-doc', 0, 0, 'Call me Ishmael.'));
    execQuery(db, buildInsertBlockFtsSql('fts-doc', 1, 0, 'Some years ago never mind how long precisely.'));

    const ann = {
      id: 'fts-note-1',
      doc_hash: 'fts-doc',
      group_id: 'local',
      author_id: 'me',
      type: 'comment' as const,
      anchor: {
        source_cts_hash: 'fts-doc',
        block_index: 0,
        start_offset: 0,
        end_offset: 7,
        relative_progress: 0,
        exact: 'Call me',
        prefix: '',
        suffix: '',
      },
      body_text: 'Iconic opening sentence about Ishmael',
      created_at: 1000,
    };
    execQuery(db, buildSaveAnnotationSql(ann));
    execQuery(db, buildUpsertResolvedAnchorSql(ann));
    execQuery(db, buildInsertNoteFtsSql(ann.id, 'fts-doc', ann.body_text));

    const ftsQuery = buildSafeFtsQuery('Ishmael');
    const blockHits = allQuery(db, buildSearchBlocksFtsSql(ftsQuery, undefined, 10));
    expect(blockHits).toHaveLength(1);
    expect(String(blockHits[0].snippet)).toContain('<<Ishmael>>');

    const noteHits = allQuery(db, buildSearchNotesFtsSql(ftsQuery, ['me'], undefined, 10));
    expect(noteHits).toHaveLength(1);
    expect(String(noteHits[0].annotation_id)).toBe('fts-note-1');

    execQuery(db, buildDeleteNoteFtsSql(ann.id));
    expect(allQuery(db, buildSearchNotesFtsSql(ftsQuery, ['me'], undefined, 10))).toHaveLength(0);
  });

  it('resetSyncCursors zeroes every populated cursor so pull-from-zero returns the full delta', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    execQuery(db, buildSetSyncCursorSql('grp-1', 5, 100));
    execQuery(db, buildSetSyncCursorSql('grp-2', 7, 100));
    const cursorOf = (groupId: string) =>
      Number(allQuery(db, buildGetSyncCursorSql(groupId))[0]?.last_seq ?? 0);
    expect(cursorOf('grp-1')).toBe(5);
    expect(cursorOf('grp-2')).toBe(7);

    // The monotonic setter alone cannot rewind (MAX guard): a stale writer
    // asking for 0 loses, which is exactly why the reset needs its own SQL.
    execQuery(db, buildSetSyncCursorSql('grp-1', 0, 200));
    expect(cursorOf('grp-1')).toBe(5);

    // The reset builder zeroes every group's row, unconditionally.
    const resetQ = buildResetSyncCursorsSql(300);
    expect(resetQ.sql).not.toContain('MAX');
    execQuery(db, resetQ);
    expect(cursorOf('grp-1')).toBe(0);
    expect(cursorOf('grp-2')).toBe(0);
    expect(
      allQuery(db, { sql: 'SELECT last_seq, updated_at FROM sync_cursors WHERE group_id = ?', params: ['grp-1'] })
    ).toEqual([{ last_seq: 0, updated_at: 300 }]);

    // Pull-from-zero returns the full delta: with the cursor at 0, a delta
    // query (`seq > cursor`) over the server rows returns every row, where
    // the pre-reset cursor would have returned none.
    db.exec('CREATE TABLE server_delta (seq INTEGER PRIMARY KEY, id TEXT NOT NULL)');
    db.exec(
      "INSERT INTO server_delta (seq, id) VALUES (1, 'ann-1'), (2, 'ann-2'), (3, 'ann-3'), (5, 'ann-5')"
    );
    const deltaSince = (since: number) =>
      (
        db.prepare('SELECT id FROM server_delta WHERE seq > ? ORDER BY seq ASC').all(since) as Array<{
          id: string;
        }>
      ).map((r) => r.id);
    expect(deltaSince(5)).toEqual([]);
    expect(deltaSince(cursorOf('grp-1'))).toEqual(['ann-1', 'ann-2', 'ann-3', 'ann-5']);

    // After the full pull the monotonic setter advances from zero again.
    execQuery(db, buildSetSyncCursorSql('grp-1', 5, 400));
    expect(cursorOf('grp-1')).toBe(5);
  });

  it('seals time-capsule predictions until reader high-water crosses unlock_at_block', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    execQuery(
      db,
      buildUpsertDocumentSql({
        cts_hash: 'pred-doc',
        title: 'Prediction Book',
        opfs_cts_path: '/docs/pred.cts.json',
        total_blocks: 30,
        shingle_signature: [1],
      })
    );
    execQuery(db, buildInitProgressSql('pred-doc'));

    const prediction = {
      id: 'pred-1',
      doc_hash: 'pred-doc',
      group_id: 'grp-pred',
      author_id: 'friend',
      type: 'comment' as const,
      anchor: {
        source_cts_hash: 'pred-doc',
        block_index: 2,
        start_offset: 0,
        end_offset: 5,
        relative_progress: 0.1,
        exact: 'clue',
        prefix: '',
        suffix: '',
      },
      body_text: 'Butler did it',
      created_at: 1000,
      unlock_at_block: 15,
      unlock_chapter_title: 'Chapter 5',
    };
    execQuery(db, buildSaveAnnotationSql(prediction));
    execQuery(db, buildUpsertResolvedAnchorSql(prediction));

    // At block 5 (even though block 2 is read past!), sealed until block 15
    execQuery(db, buildUpdateProgressSql({ cts_hash: 'pred-doc', high_water_block: 5, high_water_offset: 10 }));
    const before = allQuery(
      db,
      buildVisibleAnnotationsSql({
        local_doc_hash: 'pred-doc',
        group_id: 'grp-pred',
        current_user_id: 'me',
        start_block: 0,
        end_block: 20,
      })
    );
    expect(before).toHaveLength(0);

    // Crossing block 15 unseals it and returns it in getNewlyUnsealedPredictions
    execQuery(db, buildUpdateProgressSql({ cts_hash: 'pred-doc', high_water_block: 16, high_water_offset: 0 }));
    const unsealed = allQuery(
      db,
      buildNewlyUnsealedPredictionsSql({
        local_doc_hash: 'pred-doc',
        group_id: 'grp-pred',
        prev_high_water: 5,
        next_high_water: 16,
        current_user_id: 'me',
      })
    );
    expect(unsealed.map((r) => r.id)).toEqual(['pred-1']);
  });
});

describe('Sprint 2B: highlight inks and bookmarks', () => {
  function annotationInput(overrides: Record<string, unknown> = {}) {
    return {
      id: 'hl-1',
      doc_hash: 'book-1',
      group_id: 'group-1',
      author_id: 'me',
      type: 'highlight' as const,
      anchor: {
        source_cts_hash: 'book-1',
        block_index: 3,
        start_offset: 0,
        end_offset: 8,
        relative_progress: 0.03,
        exact: 'passage',
        prefix: '',
        suffix: '',
      },
      created_at: 4000,
      ...overrides,
    };
  }

  it('persists highlight_color on save and returns it from notebook queries', () => {
    const db = new DatabaseSync(':memory:');
    runSchemaMigrations({ exec: (arg: unknown) => {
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
    } });

    const input = annotationInput({ highlight_color: 'sage' });
    execQuery(db, buildSaveAnnotationSql(input));
    execQuery(db, buildUpsertResolvedAnchorSql(input));
    execQuery(db, buildSaveAnnotationSql(annotationInput({ id: 'hl-2', highlight_color: undefined })));
    execQuery(db, buildUpsertResolvedAnchorSql(annotationInput({ id: 'hl-2' })));

    const visible = allQuery(
      db,
      buildVisibleAnnotationsSql({
        local_doc_hash: 'book-1',
        group_id: 'group-1',
        current_user_id: 'me',
        start_block: 0,
        end_block: 10,
      })
    ).map(mapRowToVisibleAnnotation);

    expect(visible.find((a) => a.id === 'hl-1')?.highlight_color).toBe('sage');
    expect(visible.find((a) => a.id === 'hl-2')?.highlight_color).toBe('amber');

    const notebook = allQuery(
      db,
      buildBookNotebookSql({ local_doc_hash: 'book-1', viewer_ids: ['me'] })
    ).map(mapRowToVisibleAnnotation);
    expect(notebook.find((a) => a.id === 'hl-1')?.highlight_color).toBe('sage');
  });

  it('adds highlight_color to a legacy annotations table', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY, doc_hash TEXT NOT NULL, group_id TEXT NOT NULL,
        author_id TEXT NOT NULL, type TEXT, source_cts_hash TEXT NOT NULL,
        block_index INTEGER NOT NULL, start_offset INTEGER NOT NULL,
        end_offset INTEGER NOT NULL, relative_progress REAL NOT NULL,
        exact TEXT NOT NULL, prefix TEXT NOT NULL, suffix TEXT NOT NULL,
        body_text TEXT, audio_opfs_path TEXT, audio_remote_url TEXT,
        waveform_peaks BLOB, sync_status TEXT NOT NULL DEFAULT 'local',
        created_at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    runSchemaMigrations({ exec: (arg: unknown) => {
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
    } });

    const cols = db.prepare('PRAGMA table_info(annotations)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain('highlight_color');
  });

  it('toggles, lists, and deletes bookmarks one block at a time', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    const first = {
      id: 'bm-2',
      cts_hash: 'book-1',
      block_index: 20,
      chapter_index: 1,
      chapter_title: 'Two',
      snippet: 'second ribbon',
      created_at: 2000,
    };
    execQuery(db, buildSaveBookmarkSql({ ...first, id: 'bm-1', block_index: 10, snippet: 'first ribbon' }));

    // A find for an unmarked block returns nothing; marking it then finds the row.
    expect(allQuery(db, buildFindBookmarkAtSql('book-1', 20))).toHaveLength(0);
    execQuery(db, buildSaveBookmarkSql(first));
    const found = allQuery(db, buildFindBookmarkAtSql('book-1', 20)).map(mapRowToBookmark);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: 'bm-2', chapter_title: 'Two', snippet: 'second ribbon' });

    const listed = allQuery(db, buildListBookmarksSql('book-1')).map(mapRowToBookmark);
    expect(listed.map((b) => b.block_index)).toEqual([10, 20]);

    // A second tap on the same block removes it.
    execQuery(db, buildDeleteBookmarkSql(found[0].id));
    expect(allQuery(db, buildListBookmarksSql('book-1')).map(mapRowToBookmark)).toHaveLength(1);
    expect(allQuery(db, buildListBookmarksSql('book-1')).map(mapRowToBookmark)[0].block_index).toBe(10);
  });

  it('lists every ribbon across books, newest first, for the library shelf', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    const base = { chapter_index: 0, chapter_title: null, snippet: 'x' };
    execQuery(db, buildSaveBookmarkSql({ ...base, id: 'a', cts_hash: 'book-1', block_index: 3, created_at: 100 }));
    execQuery(db, buildSaveBookmarkSql({ ...base, id: 'b', cts_hash: 'book-2', block_index: 9, created_at: 300 }));
    execQuery(db, buildSaveBookmarkSql({ ...base, id: 'c', cts_hash: 'book-1', block_index: 1, created_at: 200 }));
    const all = allQuery(db, buildListAllBookmarksSql()).map(mapRowToBookmark);
    expect(all.map((b) => b.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('Sprint 2C: reading activity and daily streaks', () => {
  function statsFor(db: InstanceType<typeof DatabaseSync>, todayKey: string) {    const row = allQuery(db, buildReadingStatsSql(todayKey))[0] ?? {};
    const days = allQuery(db, buildReadingDayKeysSql()).map((r) => String(r.day_key));
    return mapRowToReadingStats(row, days, todayKey);
  }

  it('accumulates seconds and blocks per day into streak, totals, and today', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);

    execQuery(
      db,
      buildRecordReadingActivitySql(
        { day_key: '2026-01-01', seconds_delta: 600, blocks_delta: 4 },
        1000
      )
    );
    execQuery(
      db,
      buildRecordReadingActivitySql(
        { day_key: '2026-01-02', seconds_delta: 1200, blocks_delta: 9 },
        2000
      )
    );
    execQuery(
      db,
      buildRecordReadingActivitySql(
        { day_key: '2026-01-02', seconds_delta: 300, blocks_delta: 2 },
        3000
      )
    );

    expect(statsFor(db, '2026-01-02')).toEqual({
      currentStreak: 2,
      longestStreak: 2,
      totalSeconds: 2100,
      booksFinished: 0,
      todaySeconds: 1500,
    });

    const row = allQuery(db, {
      sql: 'SELECT seconds_read, blocks_read FROM reading_daily_log WHERE day_key = ?',
      params: ['2026-01-02'],
    })[0];
    expect(row).toMatchObject({ seconds_read: 1500, blocks_read: 11 });
  });

  it('breaks the current streak after a missed day while keeping the longest', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    for (const day of ['2026-02-01', '2026-02-02', '2026-02-03', '2026-02-06']) {
      execQuery(
        db,
        buildRecordReadingActivitySql({ day_key: day, seconds_delta: 60, blocks_delta: 1 }, 1)
      );
    }

    expect(statsFor(db, '2026-02-08')).toMatchObject({
      currentStreak: 0,
      longestStreak: 3,
      totalSeconds: 240,
      todaySeconds: 0,
    });
  });

  it('counts finished books and ignores removed ones', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    for (const [hash, pct] of [
      ['finished-1', 100],
      ['finished-2', 99.6],
      ['still-reading', 40],
      ['removed', 100],
    ] as const) {
      execQuery(db, buildUpdateReadingStatsSql({ cts_hash: hash, progress_pct: pct, now: 1 }));
    }
    execQuery(db, buildDeleteDocumentSql('removed', 2));

    expect(statsFor(db, '2026-03-01').booksFinished).toBe(2);
  });

  it('clamps negative or non-finite deltas to zero', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    execQuery(
      db,
      buildRecordReadingActivitySql(
        { day_key: '2026-04-01', seconds_delta: -30, blocks_delta: Number.NaN },
        1
      )
    );
    expect(statsFor(db, '2026-04-01')).toMatchObject({ totalSeconds: 0, todaySeconds: 0 });
  });
});

describe('Sprint 2D: custom shelves and metadata', () => {
  const SHELF_A = { id: 'shelf-a', name: 'Favourites', created_at: 1000 };
  const SHELF_B = { id: 'shelf-b', name: 'Read in 2026', created_at: 2000 };

  function setup() {
    const db = new DatabaseSync(':memory:');
    db.exec(SCHEMA_MIGRATION_SQL);
    for (const shelf of [SHELF_A, SHELF_B]) {
      execQuery(db, buildCreateShelfSql(shelf));
    }
    for (const [hash, title] of [
      ['book-one', 'First Book'],
      ['book-two', 'Second Book'],
    ]) {
      execQuery(
        db,
        buildUpsertDocumentSql(
          {
            cts_hash: hash,
            title,
            opfs_cts_path: `/docs/${hash}.cts.json`,
            total_blocks: 10,
            shingle_signature: [1],
          },
          1000
        )
      );
      execQuery(db, buildInitProgressSql(hash, 1000));
    }
    return db;
  }

  const shelves = (db: InstanceType<typeof DatabaseSync>) =>
    db.prepare(SQL_LIST_SHELVES).all().map((row) => mapRowToShelf(row as Record<string, unknown>));

  const assignments = (db: InstanceType<typeof DatabaseSync>) =>
    mapRowsToBookShelfMap(
      db.prepare(SQL_LIST_BOOK_SHELVES).all() as Record<string, unknown>[]
    );

  it('lists shelves in creation order and finds one by its unique name', () => {
    const db = setup();
    expect(shelves(db)).toEqual([SHELF_A, SHELF_B]);

    const q = buildFindShelfByNameSql('Favourites');
    expect(allQuery(db, q).map(mapRowToShelf)).toEqual([SHELF_A]);
    expect(allQuery(db, buildFindShelfByNameSql('Missing'))).toHaveLength(0);

    expect(() =>
      execQuery(db, buildCreateShelfSql({ id: 'shelf-c', name: 'Favourites', created_at: 3000 }))
    ).toThrow();
  });

  it('assigns a book to several shelves and replaces the set on the next save', () => {
    const db = setup();
    execQuery(db, buildInsertBookShelfSql(SHELF_A.id, 'book-one', 100));
    execQuery(db, buildInsertBookShelfSql(SHELF_B.id, 'book-one', 200));
    execQuery(db, buildInsertBookShelfSql(SHELF_A.id, 'book-two', 300));

    expect(assignments(db)).toEqual({
      'book-one': [SHELF_A.id, SHELF_B.id],
      'book-two': [SHELF_A.id],
    });

    // Saving a new set is a full replacement for that book only.
    execQuery(db, buildClearBookShelvesSql('book-one'));
    execQuery(db, buildInsertBookShelfSql(SHELF_B.id, 'book-one', 400));
    expect(assignments(db)).toEqual({
      'book-one': [SHELF_B.id],
      'book-two': [SHELF_A.id],
    });

    // The composite primary key makes a repeated assignment a no-op.
    execQuery(db, buildInsertBookShelfSql(SHELF_B.id, 'book-one', 500));
    expect(assignments(db)['book-one']).toEqual([SHELF_B.id]);
  });

  it('deletes a shelf and its memberships without touching the books or other shelves', () => {
    const db = setup();
    execQuery(db, buildInsertBookShelfSql(SHELF_A.id, 'book-one', 100));
    execQuery(db, buildInsertBookShelfSql(SHELF_B.id, 'book-one', 200));

    for (const q of buildDeleteShelfSqls(SHELF_A.id)) execQuery(db, q);

    expect(shelves(db)).toEqual([SHELF_B]);
    expect(assignments(db)).toEqual({ 'book-one': [SHELF_B.id] });
    const titles = db
      .prepare('SELECT title FROM documents ORDER BY cts_hash')
      .all()
      .map((row) => row.title);
    expect(titles).toEqual(['First Book', 'Second Book']);
  });

  it('renames a document without changing its author or progress', () => {
    const db = setup();
    execQuery(db, buildUpsertDocumentMetaSql({ cts_hash: 'book-one', author: 'Ada', language: 'en' }));
    execQuery(
      db,
      buildUpdateReadingStatsSql({ cts_hash: 'book-one', progress_pct: 40, now: 2000 })
    );

    execQuery(db, buildUpdateDocumentTitleSql('book-one', 'A Better Title'));
    const doc = mapRowToStoredDocument(
      allQuery(db, { sql: SQL_LIST_DOCUMENTS, params: [] }).find(
        (row) => row.cts_hash === 'book-one'
      )!
    );
    expect(doc.title).toBe('A Better Title');
    expect(doc.author).toBe('Ada');
    expect(doc.progress_pct).toBe(40);
  });

  it('purges shelf memberships with the removed book', () => {
    const db = setup();
    execQuery(db, buildInsertBookShelfSql(SHELF_A.id, 'book-one', 100));
    execQuery(db, buildInsertBookShelfSql(SHELF_A.id, 'book-two', 200));

    execQuery(db, buildDeleteDocumentSql('book-one', 300));
    for (const q of buildPurgeDocumentSqls('book-one')) execQuery(db, q);

    expect(assignments(db)).toEqual({ 'book-two': [SHELF_A.id] });
  });
});
