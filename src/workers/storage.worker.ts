import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import type { RpcRequest, RpcResponse, StorageMode, StorageRpcMap } from './rpcTypes';
import {
  buildChapterHotspotsSql,
  buildDeleteAnnotationSql,
  buildInitProgressSql,
  buildPurgeAnnotationSql,
  buildRestoreAnnotationSql,
  buildMarkSampleSql,
  buildMarkAudioCachedSql,
  buildSaveAnnotationSql,
  buildUpcomingVoicePrefetchSql,
  buildGetPositionSql,
  buildSavePositionSql,
  buildUpdateProgressSql,
  mapRowToReadingPosition,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  buildVisibleAnnotationsSql,
  mapRowToHotspot,
  mapRowToStoredDocument,
  mapRowToVisibleAnnotation,
  mapRowToVoicePrefetch,
  SCHEMA_MIGRATION_SQL,
  SQL_LIST_DOCUMENTS,
  type SqlBindValue,
} from './storageSchema';

let dbInstance: Database | null = null;
let activeStorageMode: StorageMode = 'memory';
let initPromise: Promise<{ storageMode: StorageMode }> | null = null;

function postRpcResponse(response: RpcResponse): void {
  (globalThis as unknown as { postMessage(data: unknown): void }).postMessage(response);
}

async function initDatabase(): Promise<{ storageMode: StorageMode }> {
  if (dbInstance) {
    return { storageMode: activeStorageMode };
  }
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    const sqlite3 = await sqlite3InitModule();
    let db: Database;
    let mode: StorageMode = 'memory';

    try {
      const poolUtil = await sqlite3.installOpfsSAHPoolVfs({
        directory: '/marge-db',
        initialCapacity: 6,
      });
      db = new poolUtil.OpfsSAHPoolDb('/marge.sqlite3');
      mode = 'opfs-sahpool';
    } catch {
      db = new sqlite3.oo1.DB(':memory:', 'ct');
      mode = 'memory';
    }

    db.exec(SCHEMA_MIGRATION_SQL);
    dbInstance = db;
    activeStorageMode = mode;
    return { storageMode: mode };
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

async function ensureDb(): Promise<Database> {
  if (!dbInstance) {
    await initDatabase();
  }
  if (!dbInstance) {
    throw new Error('SQLite database failed to initialize');
  }
  return dbInstance;
}

function queryRows(
  db: Database,
  sql: string,
  params: SqlBindValue[] = []
): Record<string, unknown>[] {
  return db.exec({
    sql,
    bind: params,
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as unknown as Record<string, unknown>[];
}

function runStatement(db: Database, sql: string, params: SqlBindValue[] = []): void {
  db.exec({
    sql,
    bind: params,
  });
}

async function handleRpc<M extends keyof StorageRpcMap>(
  method: M,
  params: StorageRpcMap[M]['params']
): Promise<StorageRpcMap[M]['result']> {
  switch (method) {
    case 'init': {
      return await initDatabase();
    }

    case 'upsertDocument': {
      const db = await ensureDb();
      const docMeta = params as StorageRpcMap['upsertDocument']['params'];
      const now = Date.now();
      const upsertQ = buildUpsertDocumentSql(docMeta, now);
      const progQ = buildInitProgressSql(docMeta.cts_hash, now);
      db.transaction(() => {
        runStatement(db, upsertQ.sql, upsertQ.params);
        runStatement(db, progQ.sql, progQ.params);
        if (docMeta.sample_id) {
          const sampleQ = buildMarkSampleSql(docMeta.sample_id, docMeta.cts_hash);
          runStatement(db, sampleQ.sql, sampleQ.params);
        }
      });
      return { ok: true };
    }

    case 'listDocuments': {
      const db = await ensureDb();
      const rows = queryRows(db, SQL_LIST_DOCUMENTS);
      return rows.map(mapRowToStoredDocument);
    }

    case 'updateProgress': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['updateProgress']['params'];
      const q = buildUpdateProgressSql(input, Date.now());
      runStatement(db, q.sql, q.params);
      const rows = queryRows(
        db,
        'SELECT high_water_block, high_water_offset FROM reading_progress WHERE cts_hash = ?',
        [input.cts_hash]
      );
      const row = rows[0];
      return {
        high_water_block: Number(row?.high_water_block ?? input.high_water_block),
        high_water_offset: Number(row?.high_water_offset ?? input.high_water_offset),
      };
    }

    case 'savePosition': {
      const db = await ensureDb();
      const q = buildSavePositionSql(
        params as StorageRpcMap['savePosition']['params'],
        Date.now()
      );
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getPosition': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['getPosition']['params'];
      const q = buildGetPositionSql(cts_hash);
      const row = queryRows(db, q.sql, q.params)[0];
      return (row ? mapRowToReadingPosition(row) : null) as StorageRpcMap[M]['result'];
    }

    case 'saveAnnotation': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['saveAnnotation']['params'];
      const saveQ = buildSaveAnnotationSql(input);
      const anchorQ = buildUpsertResolvedAnchorSql(input);
      db.transaction(() => {
        runStatement(db, saveQ.sql, saveQ.params);
        runStatement(db, anchorQ.sql, anchorQ.params);
      });
      return { id: input.id };
    }

    case 'deleteAnnotation':
    case 'restoreAnnotation': {
      const db = await ensureDb();
      const { id } = params as StorageRpcMap['deleteAnnotation']['params'];
      const q =
        method === 'deleteAnnotation' ? buildDeleteAnnotationSql(id) : buildRestoreAnnotationSql(id);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'purgeAnnotation': {
      const db = await ensureDb();
      const { id } = params as StorageRpcMap['purgeAnnotation']['params'];
      db.transaction(() => {
        for (const q of buildPurgeAnnotationSql(id)) runStatement(db, q.sql, q.params);
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getVisibleAnnotations': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['getVisibleAnnotations']['params'];
      const q = buildVisibleAnnotationsSql(input);
      const rows = queryRows(db, q.sql, q.params);
      return rows.map(mapRowToVisibleAnnotation);
    }

    case 'getUpcomingVoicePrefetch': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['getUpcomingVoicePrefetch']['params'];
      const q = buildUpcomingVoicePrefetchSql(input);
      const rows = queryRows(db, q.sql, q.params);
      return rows.map(mapRowToVoicePrefetch);
    }

    case 'markAudioCached': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['markAudioCached']['params'];
      const q = buildMarkAudioCachedSql(input);
      runStatement(db, q.sql, q.params);
      return { ok: true };
    }

    case 'getChapterHotspots': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['getChapterHotspots']['params'];
      const q = buildChapterHotspotsSql(input);
      const rows = queryRows(db, q.sql, q.params);
      return rows.map(mapRowToHotspot);
    }

    default:
      throw new Error(`Unknown storage RPC method: ${String(method)}`);
  }
}

addEventListener('message', async (event: MessageEvent<RpcRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'string' || typeof req.method !== 'string') {
    return;
  }

  try {
    const result = await handleRpc(req.method as keyof StorageRpcMap, req.params as never);
    postRpcResponse({ id: req.id, ok: true, result });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    postRpcResponse({
      id: req.id,
      ok: false,
      error: { message: error.message, stack: error.stack },
    });
  }
});
