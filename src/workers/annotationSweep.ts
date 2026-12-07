import type { Database } from '@sqlite.org/sqlite-wasm';
import { buildPurgeAnnotationSql, SQL_LIST_HIDDEN_ANNOTATIONS } from './storageSchema';

/**
 * Finishes the deletions whose Undo window was cut short by the page closing.
 * The tombstones stay, so a later group import cannot bring a record back.
 */
export async function purgeHiddenAnnotations(
  db: Database,
  removeFile: (opfsPath: string) => Promise<void>
): Promise<void> {
  const hidden = db.exec({
    sql: SQL_LIST_HIDDEN_ANNOTATIONS,
    rowMode: 'object',
    returnValue: 'resultRows',
  }) as unknown as Array<{ id: string; audio_opfs_path: string | null }>;

  for (const { id, audio_opfs_path } of hidden) {
    if (audio_opfs_path) {
      try {
        await removeFile(audio_opfs_path);
      } catch (err) {
        if ((err as Error).name !== 'NotFoundError') {
          // The row is the only record of the file, so keep it for the next start.
          console.warn('Could not remove deleted audio:', err);
          continue;
        }
      }
    }
    db.transaction(() => {
      for (const q of buildPurgeAnnotationSql(id)) db.exec({ sql: q.sql, bind: q.params });
    });
  }
}
