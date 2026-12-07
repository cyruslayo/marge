import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import type { RpcRequest, RpcResponse, StorageRpcMap } from './rpcTypes';
import {
  buildChapterHotspotsSql,
  buildDeleteAnnotationSql,
  buildMarkSampleSql,
  buildPurgeAnnotationSql,
  buildRestoreAnnotationSql,
  buildGetPositionSql,
  buildSavePositionSql,
  mapRowToReadingPosition,
  buildInitProgressSql,
  buildMarkAudioCachedSql,
  buildSaveAnnotationSql,
  buildUpcomingVoicePrefetchSql,
  buildUpdateProgressSql,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  buildVisibleAnnotationsSql,
  mapRowToHotspot,
  mapRowToStoredDocument,
  mapRowToVisibleAnnotation,
  mapRowToVoicePrefetch,
  SCHEMA_MIGRATION_SQL,
  SQL_LIST_DOCUMENTS,
  type SqlQuery,
} from './storageSchema';
import { WorkerRpcClient, type WorkerLike } from './workerClient';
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
    mock.emitMessage({ id: req1.id, ok: true, result: { storageMode: 'opfs-sahpool' } });

    await expect(p2).resolves.toEqual([]);
    await expect(p1).resolves.toEqual({ storageMode: 'opfs-sahpool' });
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
