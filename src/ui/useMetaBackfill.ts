import { useEffect, useRef } from 'react';
import { mediaClient, storageClient } from '../workers/workerClient';
import { indexDocumentText } from './documentIndex';

/** Only the first call in a page load runs. Books imported later record their own facts. */
let backfillStarted = false;

/**
 * Fills in what books imported before a feature existed lack: EPUB facts (author, language,
 * cover) in document_meta, and search text in blocks_fts. Every book is checked for both, so a
 * book with metadata but no text index is still indexed. Sequential; a book that fails is
 * skipped until the next page load. The canonical document is read only for a book that needs
 * one of those. Returns the number of metadata rows written; refresh runs only when that is > 0.
 */
export async function backfillDocumentMeta(refresh: () => Promise<unknown>): Promise<number> {
  const missing = new Set(await storageClient.listDocumentsMissingMeta());

  let written = 0;
  for (const doc of await storageClient.listDocuments()) {
    const needsMeta = missing.has(doc.cts_hash);
    const canIndex = typeof storageClient.indexDocumentBlocks === 'function';
    const needsFts =
      canIndex && typeof storageClient.isDocumentIndexed === 'function'
        ? !(await storageClient.isDocumentIndexed({ cts_hash: doc.cts_hash }).catch(() => true))
        : false;
    if (!needsMeta && !needsFts) continue;
    try {
      const canonical = await mediaClient.readCanonicalDocument(doc.opfs_cts_path);
      if (needsMeta) {
        await storageClient.upsertDocumentMeta({
          cts_hash: doc.cts_hash,
          author: canonical.author ?? null,
          // '' rather than null: a book with no EPUB facts at all would otherwise be
          // re-read on every load (all-null rows count as missing).
          language: canonical.language ?? '',
          cover_asset_id: canonical.cover_asset_id ?? null,
        });
        written += 1;
      }
      if (needsFts) await indexDocumentText(storageClient, doc.cts_hash, canonical);
    } catch (err) {
      console.warn(`Failed to backfill metadata for ${doc.cts_hash}:`, err);
    }
  }

  if (written > 0) await refresh();
  return written;
}

/** Starts the backfill once per page load, when the library is readable and OPFS-backed. */
export function useMetaBackfill(enabled: boolean, refresh: () => Promise<unknown>): void {
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  });

  useEffect(() => {
    if (!enabled || backfillStarted) return;
    backfillStarted = true;
    backfillDocumentMeta(() => refreshRef.current()).catch((err) =>
      console.warn('Metadata backfill stopped:', err)
    );
  }, [enabled]);
}
