import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { purgeHiddenAnnotations } from './annotationSweep';
import { removeOpfsFile } from './opfsPath';
import type { RpcRequest, RpcResponse, StorageRpcMap } from './rpcTypes';
import { createStorageSession } from './storageSession';
import {
  buildChapterHotspotsSql,
  buildClearDocumentTombstoneSql,
  buildDeleteDocumentSql,
  buildDocumentCtsPathSql,
  buildListDocumentAudioPathsSql,
  buildPurgeDocumentSqls,
  buildRestoreDocumentSql,
  SQL_LIST_DELETED_DOCUMENTS,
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
  buildTouchOpenedSql,
  buildUpdateReadingStatsSql,
  buildUpsertDocumentMetaSql,
  mapRowToReadingPosition,
  buildUpsertDocumentSql,
  SQL_LIST_DOCUMENTS_MISSING_META,
  buildUpsertResolvedAnchorSql,
  buildAllNotesSql,
  buildBookNotebookSql,
  buildHiddenCountSql,
  buildVisibleAnnotationsSql,
  buildVisibleCountsByDocSql,
  mapRowToNotebookAnnotation,
  mapRowToHotspot,
  mapRowToStoredDocument,
  mapRowToVisibleAnnotation,
  mapRowToVoicePrefetch,
  SQL_LIST_DOCUMENTS,
  type SqlBindValue,
} from './storageSchema';

const session = createStorageSession(sqlite3InitModule, {
  onFirstSavedOpen: (db) => purgeHiddenAnnotations(db, removeOpfsFile),
});
const ensureDb = () => session.database();

function postRpcResponse(response: RpcResponse): void {
  (globalThis as unknown as { postMessage(data: unknown): void }).postMessage(response);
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
      return await session.init();
    }

    case 'getStorageStatus': {
      return await session.status();
    }

    case 'retryStorage': {
      return await session.retry();
    }

    case 'releaseStorage': {
      await session.release();
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'upsertDocument': {
      const db = await ensureDb();
      const docMeta = params as StorageRpcMap['upsertDocument']['params'];
      const now = Date.now();
      const upsertQ = buildUpsertDocumentSql(docMeta, now);
      const progQ = buildInitProgressSql(docMeta.cts_hash, now);
      const clearQ = buildClearDocumentTombstoneSql(docMeta.cts_hash);
      db.transaction(() => {
        // First, so a purge still pending for this book finds nothing to erase.
        runStatement(db, clearQ.sql, clearQ.params);
        runStatement(db, upsertQ.sql, upsertQ.params);
        runStatement(db, progQ.sql, progQ.params);
        if (docMeta.sample_id) {
          const sampleQ = buildMarkSampleSql(docMeta.sample_id, docMeta.cts_hash);
          runStatement(db, sampleQ.sql, sampleQ.params);
        }
      });
      return { ok: true };
    }

    case 'upsertDocumentMeta': {
      const db = await ensureDb();
      const q = buildUpsertDocumentMetaSql(params as StorageRpcMap['upsertDocumentMeta']['params']);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'updateReadingStats': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['updateReadingStats']['params'];
      const q = buildUpdateReadingStatsSql({ ...input, now: Date.now() });
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'touchOpened': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['touchOpened']['params'];
      const q = buildTouchOpenedSql(cts_hash, Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listDocumentsMissingMeta': {
      const db = await ensureDb();
      const rows = queryRows(db, SQL_LIST_DOCUMENTS_MISSING_META);
      return rows.map((row) => String(row.cts_hash)) as StorageRpcMap[M]['result'];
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

    case 'deleteDocument':
    case 'restoreDocument': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['deleteDocument']['params'];
      const q =
        method === 'deleteDocument'
          ? buildDeleteDocumentSql(cts_hash, Date.now())
          : buildRestoreDocumentSql(cts_hash);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listDeletedDocuments': {
      const db = await ensureDb();
      const rows = queryRows(db, SQL_LIST_DELETED_DOCUMENTS);
      return rows.map((row) => String(row.cts_hash)) as StorageRpcMap[M]['result'];
    }

    case 'purgeDocument': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['purgeDocument']['params'];
      const out: StorageRpcMap['purgeDocument']['result'] = {
        purged: false,
        audio_paths: [],
        opfs_cts_path: null,
      };
      // One transaction: the paths are read before any row they come from is erased.
      db.transaction(() => {
        const tombstone = queryRows(
          db,
          'SELECT cts_hash FROM deleted_documents WHERE cts_hash = ?',
          [cts_hash]
        );
        if (tombstone.length === 0) return;
        const pathQ = buildDocumentCtsPathSql(cts_hash);
        const pathRow = queryRows(db, pathQ.sql, pathQ.params)[0];
        out.opfs_cts_path = pathRow?.opfs_cts_path != null ? String(pathRow.opfs_cts_path) : null;
        const audioQ = buildListDocumentAudioPathsSql(cts_hash);
        out.audio_paths = queryRows(db, audioQ.sql, audioQ.params).map((row) =>
          String(row.audio_opfs_path)
        );
        for (const q of buildPurgeDocumentSqls(cts_hash)) runStatement(db, q.sql, q.params);
        out.purged = true;
      });
      return out as StorageRpcMap[M]['result'];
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

    case 'getBookNotebook': {
      const db = await ensureDb();
      const q = buildBookNotebookSql(params as StorageRpcMap['getBookNotebook']['params']);
      return queryRows(db, q.sql, q.params).map(mapRowToVisibleAnnotation) as StorageRpcMap[M]['result'];
    }

    case 'listAllNotes': {
      const db = await ensureDb();
      const q = buildAllNotesSql(params as StorageRpcMap['listAllNotes']['params']);
      return queryRows(db, q.sql, q.params).map(mapRowToNotebookAnnotation) as StorageRpcMap[M]['result'];
    }

    case 'countHiddenAnnotations': {
      const db = await ensureDb();
      const q = buildHiddenCountSql(params as StorageRpcMap['countHiddenAnnotations']['params']);
      const [row] = queryRows(db, q.sql, q.params);
      return Number(row?.hidden_count ?? 0) as StorageRpcMap[M]['result'];
    }

    case 'countVisibleAnnotationsByDoc': {
      const db = await ensureDb();
      const q = buildVisibleCountsByDocSql(params as StorageRpcMap['countVisibleAnnotationsByDoc']['params']);
      const counts: Record<string, number> = {};
      for (const row of queryRows(db, q.sql, q.params)) {
        counts[String(row.local_doc_hash)] = Number(row.note_count);
      }
      return counts as StorageRpcMap[M]['result'];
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
