import sqlite3InitModule, { type Database } from '@sqlite.org/sqlite-wasm';
import { materializeReactions, type ReactionOp } from '../core/reactionCrdt';
import { toLocalDayKey } from '../core/readingStats';
import { purgeHiddenAnnotations } from './annotationSweep';
import { runLibraryOperation, type LibraryInput } from './librarySyncStorage';
import { removeOpfsFile } from './opfsPath';
import type { SearchHit, StorageRpcMap } from './rpcTypes';
import { createStorageSession } from './storageSession';
import {
  buildAckOutboxSql,
  buildAllNotesSql,
  buildBookNotebookSql,
  buildChapterHotspotsSql,
  buildClearBookShelvesSql,
  buildClearDocumentTombstoneSql,
  buildClearImportedHighlightMaterializationsSql,
  buildClearReadingRecordLinkSql,
  buildCreatePassageLinkSql,
  buildCreateShelfSql,
  buildDeleteAnnotationSql,
  buildDeleteBookmarkSql,
  buildDeleteDocBlocksFtsSql,
  buildDeleteDocumentSql,
  buildDeleteNoteFtsSql,
  buildDeletePassageLinkSql,
  buildDeleteShelfSqls,
  buildDocumentCtsPathSql,
  buildEnqueueOutboxSql,
  buildFailOutboxSql,
  buildFindBookmarkAtSql,
  buildFindShelfByNameSql,
  buildGetDeviceIdentitySql,
  buildGetGroupKeySql,
  buildGetPositionSql,
  buildGetSyncCursorSql,
  buildGetVaultConfigSql,
  buildHasPendingDeleteSql,
  buildHiddenCountSql,
  buildInitProgressSql,
  buildInsertBlockFtsSql,
  buildInsertBookShelfSql,
  buildInsertNoteFtsSql,
  buildListAnnotationReactionOpsSql,
  buildListBookmarksSql,
  buildListAllBookmarksSql,
  buildListDocumentAudioPathsSql,
  buildListDueOutboxSql,
  buildListPassageLinksSql,
  buildListTelemetrySql,
  buildMarkAudioCachedSql,
  buildMarkAnnotationSyncedSql,
  buildMarkCircleBookSql,
  buildMarkSampleSql,
  buildNewlyUnsealedPredictionsSql,
  buildPurgeAnnotationSql,
  buildResetSyncCursorsSql,
  buildPurgeDocumentSqls,
  buildReadingDayKeysSql,
  buildReadingStatsSql,
  buildRecordReadingActivitySql,
  buildRestoreAnnotationSql,
  buildRestoreDocumentSql,
  buildSafeFtsQuery,
  buildSaveAnnotationSql,
  buildStoredAnnotationSql,
  buildSaveBookmarkSql,
  buildSaveDeviceIdentitySql,
  buildSaveGroupKeySql,
  buildSavePositionSql,
  buildSaveVaultConfigSql,
  buildSearchBlocksFtsSql,
  buildSearchNotesFtsSql,
  buildSetSyncCursorSql,
  buildSetVaultCursorSql,
  buildStampDetailsEditedSql,
  buildTouchOpenedSql,
  buildUnmarkCircleBookSql,
  buildUpcomingVoicePrefetchSql,
  buildUpdateAnnotationReactionsSql,
  buildUpdateDocumentTitleSql,
  buildUpdateProgressSql,
  buildUpdateReadingStatsSql,
  buildUpsertDocumentMetaSql,
  buildUpsertDocumentSql,
  buildUpsertReactionOpSql,
  buildUpsertResolvedAnchorSql,
  buildUpsertTelemetrySql,
  buildVisibleAnnotationsSql,
  buildVisibleCountsByDocSql,
  mapRowToBlockSearchHit,
  mapRowToBookmark,
  mapRowToDeviceIdentity,
  mapRowToHotspot,
  mapRowToNoteSearchHit,
  mapRowToNotebookAnnotation,
  mapRowToOutboxEntry,
  mapRowToPassageLink,
  mapRowToReadingStats,
  mapRowToReadingPosition,
  mapRowToShelf,
  mapRowToStoredDocument,
  mapRowToTelemetryEntry,
  mapRowToVaultConfig,
  mapRowToVisibleAnnotation,
  mergeWithStored,
  mapRowToVoicePrefetch,
  mapRowsToBookShelfMap,
  SQL_LIST_BOOK_SHELVES,
  SQL_LIST_DELETED_DOCUMENTS,
  SQL_LIST_DOCUMENTS,
  SQL_LIST_DOCUMENTS_MISSING_META,
  SQL_LIST_SHELVES,
  type SqlBindValue,
} from './storageSchema';

import {
  commitReadingImport,
  deleteReadingRecord,
  getImportBatch,
  getImportedHighlight,
  getReadingRecordByDocumentHash,
  getStoredReadingRecord,
  linkReadingRecordToDocument,
  listImportBatches,
  listImportedHighlights,
  listImportSources,
  listReadingRecords,
  newHlc as newReadingImportHlc,
  restoreReadingRecord,
  undoReadingImport,
  unlinkReadingRecordFromDocument,
  upsertImportedHighlight,
  upsertReadingRecord,
  type ReadingImportDb,
} from './readingImportStorage';

const session = createStorageSession(sqlite3InitModule, {
  onFirstSavedOpen: (db) => purgeHiddenAnnotations(db, removeOpfsFile),
});
const ensureDb = () => session.database();

/** Adapts the wasm Database to the reading-import engine's host interface. */
function readingImportDb(db: Database): ReadingImportDb {
  return {
    query: (sql, params = []) => queryRows(db, sql, params),
    run: (sql, params = []) => runStatement(db, sql, params),
    transaction: <T>(fn: () => T): T => {
      let result!: T;
      db.transaction(() => {
        result = fn();
      });
      return result;
    },
  };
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

function syncNoteFts(
  db: Database,
  annotationId: string,
  localDocHash: string,
  bodyText?: string,
  transcriptText?: string
): void {
  const delQ = buildDeleteNoteFtsSql(annotationId);
  runStatement(db, delQ.sql, delQ.params);
  const combined = [bodyText, transcriptText].filter((s) => typeof s === 'string' && s.trim()).join('\n');
  if (combined) {
    const insQ = buildInsertNoteFtsSql(annotationId, localDocHash, combined);
    runStatement(db, insQ.sql, insQ.params);
  }
}

export async function handleStorageRpc<M extends keyof StorageRpcMap>(
  method: M,
  params: StorageRpcMap[M]['params']
): Promise<StorageRpcMap[M]['result']> {
  switch (method) {
    case 'init':
      return await session.init();

    case 'getStorageStatus':
      return await session.status();

    case 'retryStorage':
      return await session.retry();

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
        runStatement(db, clearQ.sql, clearQ.params);
        runStatement(db, upsertQ.sql, upsertQ.params);
        runStatement(db, progQ.sql, progQ.params);
        const sourceQ = docMeta.from_circle
          ? buildMarkCircleBookSql(docMeta.cts_hash)
          : buildUnmarkCircleBookSql(docMeta.cts_hash);
        runStatement(db, sourceQ.sql, sourceQ.params);
        if (docMeta.sample_id) {
          const sampleQ = buildMarkSampleSql(docMeta.sample_id, docMeta.cts_hash);
          runStatement(db, sampleQ.sql, sampleQ.params);
        }
      });
      return { ok: true };
    }

    case 'upsertDocumentMeta': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['upsertDocumentMeta']['params'];
      const q = buildUpsertDocumentMetaSql(input);
      db.transaction(() => {
        runStatement(db, q.sql, q.params);
        if (input.edited) {
          const stamp = buildStampDetailsEditedSql(input.cts_hash);
          runStatement(db, stamp.sql, stamp.params);
        }
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'updateDocumentTitle': {
      const db = await ensureDb();
      const { cts_hash, title } = params as StorageRpcMap['updateDocumentTitle']['params'];
      const clean = String(title ?? '').trim();
      if (!clean) throw new Error('A book title cannot be empty.');
      const q = buildUpdateDocumentTitleSql(cts_hash, clean);
      const stamp = buildStampDetailsEditedSql(cts_hash);
      db.transaction(() => {
        runStatement(db, q.sql, q.params);
        runStatement(db, stamp.sql, stamp.params);
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'updateReadingStats': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['updateReadingStats']['params'];
      const q = buildUpdateReadingStatsSql({ ...input, now: Date.now() });
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'recordReadingActivity': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['recordReadingActivity']['params'];
      const q = buildRecordReadingActivitySql(input, Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getReadingStats': {
      const db = await ensureDb();
      const todayKey = toLocalDayKey();
      const statsQ = buildReadingStatsSql(todayKey);
      const row = queryRows(db, statsQ.sql, statsQ.params)[0] ?? {};
      const keysQ = buildReadingDayKeysSql();
      const dayKeys = queryRows(db, keysQ.sql, keysQ.params).map((r) => String(r.day_key));
      return mapRowToReadingStats(row, dayKeys, todayKey) as StorageRpcMap[M]['result'];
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
      db.transaction(() => {
        const storedQ = buildStoredAnnotationSql(input.id);
        const row = queryRows(db, storedQ.sql, storedQ.params)[0];
        const merged = mergeWithStored(input, row);
        const saveQ = buildSaveAnnotationSql(merged);
        const anchorQ = buildUpsertResolvedAnchorSql(merged);
        runStatement(db, saveQ.sql, saveQ.params);
        runStatement(db, anchorQ.sql, anchorQ.params);
        const localHash = merged.local_doc_hash ?? merged.doc_hash;
        syncNoteFts(db, merged.id, localHash, merged.body_text, merged.transcript_text);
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
        // Companion records/highlights survive the book: clear the link and
        // the materialized-annotation references that pointed into it. The
        // annotations themselves are erased by the purge statements below.
        const linkedRecords = queryRows(
          db,
          'SELECT id FROM reading_records WHERE linked_doc_hash = ?',
          [cts_hash]
        );
        const purgeNow = Date.now();
        const purgeHlc = newReadingImportHlc(purgeNow);
        for (const linked of linkedRecords) {
          const clearMatQ = buildClearImportedHighlightMaterializationsSql(
            String(linked.id),
            purgeNow,
            purgeHlc
          );
          runStatement(db, clearMatQ.sql, clearMatQ.params);
        }
        const clearLinkQ = buildClearReadingRecordLinkSql(cts_hash, purgeNow, purgeHlc);
        runStatement(db, clearLinkQ.sql, clearLinkQ.params);
        for (const q of buildPurgeDocumentSqls(cts_hash)) runStatement(db, q.sql, q.params);
        const ftsQ = buildDeleteDocBlocksFtsSql(cts_hash);
        runStatement(db, ftsQ.sql, ftsQ.params);
        runStatement(db, 'DELETE FROM notes_fts WHERE local_doc_hash = ?', [cts_hash]);
        runStatement(db, 'DELETE FROM reading_telemetry WHERE cts_hash = ?', [cts_hash]);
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
        const ftsQ = buildDeleteNoteFtsSql(id);
        runStatement(db, ftsQ.sql, ftsQ.params);
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getVisibleAnnotations': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['getVisibleAnnotations']['params'];
      const q = buildVisibleAnnotationsSql(input);
      return queryRows(db, q.sql, q.params).map(mapRowToVisibleAnnotation);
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
      const q = buildVisibleCountsByDocSql(
        params as StorageRpcMap['countVisibleAnnotationsByDoc']['params']
      );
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
      return queryRows(db, q.sql, q.params).map(mapRowToVoicePrefetch);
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
      return queryRows(db, q.sql, q.params).map(mapRowToHotspot);
    }

    case 'enqueueOutbox': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['enqueueOutbox']['params'];
      const id = input.id ?? globalThis.crypto.randomUUID();
      const q = buildEnqueueOutboxSql(input, id, Date.now());
      runStatement(db, q.sql, q.params);
      return { id } as StorageRpcMap[M]['result'];
    }

    case 'listDueOutbox': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['listDueOutbox']['params'];
      const q = buildListDueOutboxSql(input.group_id, input.now ?? Date.now());
      return queryRows(db, q.sql, q.params).map(mapRowToOutboxEntry) as StorageRpcMap[M]['result'];
    }

    case 'ackOutbox': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['ackOutbox']['params'];
      const ackQ = buildAckOutboxSql(input.id);
      const syncQ = buildMarkAnnotationSyncedSql(input.annotation_id);
      db.transaction(() => {
        runStatement(db, ackQ.sql, ackQ.params);
        runStatement(db, syncQ.sql, syncQ.params);
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'failOutbox': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['failOutbox']['params'];
      const q = buildFailOutboxSql(input.id, input.next_retry_at);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'hasPendingDelete': {
      const db = await ensureDb();
      const { annotation_id } = params as StorageRpcMap['hasPendingDelete']['params'];
      const q = buildHasPendingDeleteSql(annotation_id);
      const rows = queryRows(db, q.sql, q.params);
      return { pending: rows.length > 0 } as StorageRpcMap[M]['result'];
    }

    case 'getSyncCursor': {
      const db = await ensureDb();
      const { group_id } = params as StorageRpcMap['getSyncCursor']['params'];
      const q = buildGetSyncCursorSql(group_id);
      const row = queryRows(db, q.sql, q.params)[0];
      return Number(row?.last_seq ?? 0) as StorageRpcMap[M]['result'];
    }

    case 'setSyncCursor': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['setSyncCursor']['params'];
      const q = buildSetSyncCursorSql(input.group_id, input.last_seq, Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'resetSyncCursors': {
      const db = await ensureDb();
      const q = buildResetSyncCursorsSql(Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'indexDocumentBlocks': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['indexDocumentBlocks']['params'];
      db.transaction(() => {
        const delQ = buildDeleteDocBlocksFtsSql(input.cts_hash);
        runStatement(db, delQ.sql, delQ.params);
        for (const b of input.blocks) {
          if (!b.text.trim()) continue;
          const insQ = buildInsertBlockFtsSql(input.cts_hash, b.block_index, b.chapter_index, b.text);
          runStatement(db, insQ.sql, insQ.params);
        }
      });
      return { indexed: input.blocks.length } as StorageRpcMap[M]['result'];
    }

    case 'isDocumentIndexed': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['isDocumentIndexed']['params'];
      const rows = queryRows(db, 'SELECT 1 AS found FROM blocks_fts WHERE cts_hash = ? LIMIT 1', [
        cts_hash,
      ]);
      return (rows.length > 0) as StorageRpcMap[M]['result'];
    }

    case 'searchLibrary': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['searchLibrary']['params'];
      const ftsQuery = buildSafeFtsQuery(input.query);
      if (!ftsQuery) return [] as StorageRpcMap[M]['result'];
      const limit = input.limit ?? 20;
      const viewerIds = input.viewer_ids ?? [];

      const notesQ = buildSearchNotesFtsSql(ftsQuery, viewerIds, input.cts_hash, Math.ceil(limit / 2));
      const blocksQ = buildSearchBlocksFtsSql(ftsQuery, input.cts_hash, limit);

      const noteHits = queryRows(db, notesQ.sql, notesQ.params).map(mapRowToNoteSearchHit);
      const blockHits = queryRows(db, blocksQ.sql, blocksQ.params).map(mapRowToBlockSearchHit);
      const combined: SearchHit[] = [...noteHits, ...blockHits].slice(0, limit);
      return combined as StorageRpcMap[M]['result'];
    }

    case 'toggleReaction': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['toggleReaction']['params'];
      const existingRows = queryRows(
        db,
        'SELECT reactions_json FROM annotations WHERE id = ?',
        [input.annotation_id]
      );
      if (existingRows.length === 0) return null as StorageRpcMap[M]['result'];

      const opQ = buildListAnnotationReactionOpsSql(input.annotation_id);
      const opRows = queryRows(db, opQ.sql, opQ.params);
      const currentOp = opRows.find(
        (r) => String(r.user_id) === input.user_id && String(r.emoji) === input.emoji
      );
      const nextActive = currentOp ? Number(currentOp.active) !== 1 : true;

      const upsertOpQ = buildUpsertReactionOpSql(
        input.annotation_id,
        input.user_id,
        input.emoji,
        nextActive,
        input.hlc
      );
      runStatement(db, upsertOpQ.sql, upsertOpQ.params);

      const allOps: ReactionOp[] = queryRows(db, opQ.sql, opQ.params).map((r) => ({
        annotation_id: String(r.annotation_id),
        user_id: String(r.user_id),
        emoji: String(r.emoji),
        active: Number(r.active) === 1,
        hlc: String(r.hlc),
      }));
      const reactions = materializeReactions(allOps);

      const updateQ = buildUpdateAnnotationReactionsSql(
        input.annotation_id,
        JSON.stringify(reactions),
        input.hlc,
        input.updated_at
      );
      runStatement(db, updateQ.sql, updateQ.params);

      const rows = queryRows(
        db,
        `SELECT a.*, lra.local_doc_hash, lra.local_block_index, lra.local_start_offset, lra.local_end_offset, lra.resolution_status,
           lra.local_continuation_json
         FROM annotations a
         INNER JOIN local_resolved_anchors lra ON lra.annotation_id = a.id
         WHERE a.id = ?`,
        [input.annotation_id]
      );
      if (!rows[0]) return null as StorageRpcMap[M]['result'];
      const mapped = mapRowToVisibleAnnotation(rows[0]);
      mapped.reaction_ops = allOps;
      return mapped as StorageRpcMap[M]['result'];
    }

    case 'getNewlyUnsealedPredictions': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['getNewlyUnsealedPredictions']['params'];
      const q = buildNewlyUnsealedPredictionsSql(input);
      return queryRows(db, q.sql, q.params).map(mapRowToVisibleAnnotation) as StorageRpcMap[M]['result'];
    }

    case 'upsertTelemetry': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['upsertTelemetry']['params'];
      const now = Date.now();
      db.transaction(() => {
        for (const entry of input.entries) {
          const q = buildUpsertTelemetrySql(
            input.cts_hash,
            entry.block_index,
            entry.dwell_ms,
            entry.reread_count,
            now
          );
          runStatement(db, q.sql, q.params);
        }
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listTelemetry': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['listTelemetry']['params'];
      const q = buildListTelemetrySql(cts_hash);
      return queryRows(db, q.sql, q.params).map(mapRowToTelemetryEntry) as StorageRpcMap[M]['result'];
    }

    case 'saveGroupKey': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['saveGroupKey']['params'];
      const q = buildSaveGroupKeySql(input.group_id, input.key_b64, Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getGroupKey': {
      const db = await ensureDb();
      const { group_id } = params as StorageRpcMap['getGroupKey']['params'];
      const q = buildGetGroupKeySql(group_id);
      const row = queryRows(db, q.sql, q.params)[0];
      return (row?.key_b64 != null ? String(row.key_b64) : null) as StorageRpcMap[M]['result'];
    }

    case 'mergeReactionOps': {
      const db = await ensureDb();
      const { ops } = params as StorageRpcMap['mergeReactionOps']['params'];
      const affectedIds = new Set<string>();
      db.transaction(() => {
        for (const op of ops) {
          const q = buildUpsertReactionOpSql(
            op.annotation_id,
            op.user_id,
            op.emoji,
            op.active,
            op.hlc
          );
          runStatement(db, q.sql, q.params);
          affectedIds.add(op.annotation_id);
        }
        for (const annId of affectedIds) {
          const listQ = buildListAnnotationReactionOpsSql(annId);
          const allOps: ReactionOp[] = queryRows(db, listQ.sql, listQ.params).map((r) => ({
            annotation_id: String(r.annotation_id),
            user_id: String(r.user_id),
            emoji: String(r.emoji),
            active: Number(r.active) === 1,
            hlc: String(r.hlc),
          }));
          const mat = materializeReactions(allOps);
          runStatement(db, 'UPDATE annotations SET reactions_json = ? WHERE id = ?', [
            JSON.stringify(mat),
            annId,
          ]);
        }
      });
      return { updated: affectedIds.size } as StorageRpcMap[M]['result'];
    }

    case 'getDeviceIdentity': {
      const db = await ensureDb();
      const q = buildGetDeviceIdentitySql();
      const row = queryRows(db, q.sql, q.params)[0];
      return (row ? mapRowToDeviceIdentity(row) : null) as StorageRpcMap[M]['result'];
    }

    case 'saveDeviceIdentity': {
      const db = await ensureDb();
      const q = buildSaveDeviceIdentitySql(params as StorageRpcMap['saveDeviceIdentity']['params']);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'createPassageLink': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['createPassageLink']['params'];
      const link = {
        ...input,
        id: input.id ?? globalThis.crypto.randomUUID(),
        created_at: input.created_at ?? Date.now(),
      };
      const q = buildCreatePassageLinkSql(link);
      runStatement(db, q.sql, q.params);
      return link as StorageRpcMap[M]['result'];
    }

    case 'listPassageLinks': {
      const db = await ensureDb();
      const { doc_hash } = params as StorageRpcMap['listPassageLinks']['params'];
      const q = buildListPassageLinksSql(doc_hash);
      return queryRows(db, q.sql, q.params).map(mapRowToPassageLink) as StorageRpcMap[M]['result'];
    }

    case 'deletePassageLink': {
      const db = await ensureDb();
      const { id } = params as StorageRpcMap['deletePassageLink']['params'];
      const q = buildDeletePassageLinkSql(id);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'getVaultConfig': {
      const db = await ensureDb();
      const q = buildGetVaultConfigSql();
      const row = queryRows(db, q.sql, q.params)[0];
      return (row ? mapRowToVaultConfig(row) : null) as StorageRpcMap[M]['result'];
    }

    case 'saveVaultConfig': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['saveVaultConfig']['params'];
      const cfg = {
        vault_id: input.vault_id,
        key_b64: input.key_b64,
        last_seq: input.last_seq ?? 0,
        updated_at: Date.now(),
      };
      const q = buildSaveVaultConfigSql(cfg);
      runStatement(db, q.sql, q.params);
      return cfg as StorageRpcMap[M]['result'];
    }

    case 'setVaultCursor': {
      const db = await ensureDb();
      const { last_seq } = params as StorageRpcMap['setVaultCursor']['params'];
      const q = buildSetVaultCursorSql(last_seq, Date.now());
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listBookmarks': {
      const db = await ensureDb();
      const { cts_hash } = params as StorageRpcMap['listBookmarks']['params'];
      const q = buildListBookmarksSql(cts_hash);
      return queryRows(db, q.sql, q.params).map(mapRowToBookmark) as StorageRpcMap[M]['result'];
    }

    case 'listAllBookmarks': {
      const db = await ensureDb();
      const q = buildListAllBookmarksSql();
      return queryRows(db, q.sql, q.params).map(mapRowToBookmark) as StorageRpcMap[M]['result'];
    }

    case 'toggleBookmark': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['toggleBookmark']['params'];
      const existingQ = buildFindBookmarkAtSql(input.cts_hash, input.block_index);
      const existing = queryRows(db, existingQ.sql, existingQ.params)[0];
      if (existing) {
        const delQ = buildDeleteBookmarkSql(String(existing.id));
        runStatement(db, delQ.sql, delQ.params);
        return { bookmarked: false, bookmark: null } as StorageRpcMap[M]['result'];
      }
      const bookmark = {
        id: globalThis.crypto.randomUUID(),
        cts_hash: input.cts_hash,
        block_index: input.block_index,
        chapter_index: input.chapter_index,
        chapter_title: input.chapter_title ?? null,
        snippet: input.snippet,
        created_at: Date.now(),
      };
      const saveQ = buildSaveBookmarkSql(bookmark);
      runStatement(db, saveQ.sql, saveQ.params);
      return { bookmarked: true, bookmark } as StorageRpcMap[M]['result'];
    }

    case 'deleteBookmark': {
      const db = await ensureDb();
      const { id } = params as StorageRpcMap['deleteBookmark']['params'];
      const q = buildDeleteBookmarkSql(id);
      runStatement(db, q.sql, q.params);
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listShelves': {
      const db = await ensureDb();
      return queryRows(db, SQL_LIST_SHELVES).map(mapRowToShelf) as StorageRpcMap[M]['result'];
    }

    case 'createShelf': {
      const db = await ensureDb();
      const { name } = params as StorageRpcMap['createShelf']['params'];
      const clean = String(name ?? '').trim();
      if (!clean) throw new Error('A shelf name is required.');
      const existingQ = buildFindShelfByNameSql(clean);
      const existing = queryRows(db, existingQ.sql, existingQ.params)[0];
      if (existing) return mapRowToShelf(existing) as StorageRpcMap[M]['result'];
      const shelf = {
        id: globalThis.crypto.randomUUID(),
        name: clean,
        created_at: Date.now(),
      };
      const q = buildCreateShelfSql(shelf);
      runStatement(db, q.sql, q.params);
      return shelf as StorageRpcMap[M]['result'];
    }

    case 'deleteShelf': {
      const db = await ensureDb();
      const { id } = params as StorageRpcMap['deleteShelf']['params'];
      db.transaction(() => {
        for (const q of buildDeleteShelfSqls(id)) runStatement(db, q.sql, q.params);
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'setBookShelves': {
      const db = await ensureDb();
      const { cts_hash, shelf_ids } = params as StorageRpcMap['setBookShelves']['params'];
      const unique = [...new Set((shelf_ids ?? []).map(String).filter(Boolean))];
      const now = Date.now();
      db.transaction(() => {
        const clearQ = buildClearBookShelvesSql(cts_hash);
        runStatement(db, clearQ.sql, clearQ.params);
        for (const shelfId of unique) {
          const q = buildInsertBookShelfSql(shelfId, cts_hash, now);
          runStatement(db, q.sql, q.params);
        }
      });
      return { ok: true } as StorageRpcMap[M]['result'];
    }

    case 'listBookShelfMap': {
      const db = await ensureDb();
      return mapRowsToBookShelfMap(queryRows(db, SQL_LIST_BOOK_SHELVES)) as StorageRpcMap[M]['result'];
    }

    case 'library': {
      const db = await ensureDb();
      const { op, input } = params as StorageRpcMap['library']['params'];
      return runLibraryOperation(
        readingImportDb(db),
        op,
        input as LibraryInput<typeof op>
      ) as StorageRpcMap[M]['result'];
    }

    case 'listReadingRecords': {
      const db = await ensureDb();
      return listReadingRecords(
        readingImportDb(db),
        params as StorageRpcMap['listReadingRecords']['params']
      ) as StorageRpcMap[M]['result'];
    }

    case 'getReadingRecord': {
      const db = await ensureDb();
      return getStoredReadingRecord(
        readingImportDb(db),
        params as StorageRpcMap['getReadingRecord']['params']
      ) as StorageRpcMap[M]['result'];
    }

    case 'upsertReadingRecord': {
      const db = await ensureDb();
      return upsertReadingRecord(
        readingImportDb(db),
        params as StorageRpcMap['upsertReadingRecord']['params']
      ) as StorageRpcMap[M]['result'];
    }

    case 'deleteReadingRecord': {
      const db = await ensureDb();
      return deleteReadingRecord(
        readingImportDb(db),
        (params as StorageRpcMap['deleteReadingRecord']['params']).id
      ) as StorageRpcMap[M]['result'];
    }

    case 'restoreReadingRecord': {
      const db = await ensureDb();
      return restoreReadingRecord(
        readingImportDb(db),
        (params as StorageRpcMap['restoreReadingRecord']['params']).id
      ) as StorageRpcMap[M]['result'];
    }

    case 'getReadingRecordByDocumentHash': {
      const db = await ensureDb();
      return getReadingRecordByDocumentHash(
        readingImportDb(db),
        (params as StorageRpcMap['getReadingRecordByDocumentHash']['params']).linked_doc_hash
      ) as StorageRpcMap[M]['result'];
    }

    case 'linkReadingRecordToDocument': {
      const db = await ensureDb();
      const input = params as StorageRpcMap['linkReadingRecordToDocument']['params'];
      return linkReadingRecordToDocument(
        readingImportDb(db),
        input.record_id,
        input.linked_doc_hash
      ) as StorageRpcMap[M]['result'];
    }

    case 'unlinkReadingRecordFromDocument': {
      const db = await ensureDb();
      return unlinkReadingRecordFromDocument(
        readingImportDb(db),
        (params as StorageRpcMap['unlinkReadingRecordFromDocument']['params']).record_id
      ) as StorageRpcMap[M]['result'];
    }

    case 'listImportedHighlights': {
      const db = await ensureDb();
      return listImportedHighlights(
        readingImportDb(db),
        (params as StorageRpcMap['listImportedHighlights']['params']).record_id
      ) as StorageRpcMap[M]['result'];
    }

    case 'getImportedHighlight': {
      const db = await ensureDb();
      return getImportedHighlight(
        readingImportDb(db),
        (params as StorageRpcMap['getImportedHighlight']['params']).id
      ) as StorageRpcMap[M]['result'];
    }

    case 'upsertImportedHighlight': {
      const db = await ensureDb();
      return upsertImportedHighlight(
        readingImportDb(db),
        params as StorageRpcMap['upsertImportedHighlight']['params']
      ) as StorageRpcMap[M]['result'];
    }

    case 'listImportSources': {
      const db = await ensureDb();
      return listImportSources(readingImportDb(db)) as StorageRpcMap[M]['result'];
    }

    case 'listImportBatches': {
      const db = await ensureDb();
      return listImportBatches(
        readingImportDb(db),
        (params as StorageRpcMap['listImportBatches']['params']).source_id
      ) as StorageRpcMap[M]['result'];
    }

    case 'getImportBatch': {
      const db = await ensureDb();
      return getImportBatch(
        readingImportDb(db),
        (params as StorageRpcMap['getImportBatch']['params']).id
      ) as StorageRpcMap[M]['result'];
    }

    case 'commitReadingImport': {
      const db = await ensureDb();
      return commitReadingImport(
        readingImportDb(db),
        params as StorageRpcMap['commitReadingImport']['params']
      ) as StorageRpcMap[M]['result'];
    }

    case 'undoReadingImport': {
      const db = await ensureDb();
      return undoReadingImport(
        readingImportDb(db),
        (params as StorageRpcMap['undoReadingImport']['params']).batch_id
      ) as StorageRpcMap[M]['result'];
    }
    default:
      throw new Error(`Unknown storage RPC method: ${String(method)}`);
  }
}
