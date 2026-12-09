import { useEffect, useRef } from 'react';
import { mediaClient, storageClient } from '../workers/workerClient';

/** Only the first call in a page load runs. Books imported later record their own facts. */
let backfillStarted = false;

/**
 * Records EPUB facts (author, language, cover) for books imported before document_meta
 * existed. Sequential, and a book that fails is skipped until the next page load.
 */
export async function backfillDocumentMeta(refresh: () => Promise<unknown>): Promise<number> {
  const missing = new Set(await storageClient.listDocumentsMissingMeta());
  if (missing.size === 0) return 0;

  let written = 0;
  for (const doc of await storageClient.listDocuments()) {
    const needsMeta = missing.has(doc.cts_hash);
    const needsFts =
      typeof storageClient.isDocumentIndexed === 'function'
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
      if (needsFts && typeof storageClient.indexDocumentBlocks === 'function') {
        await storageClient.indexDocumentBlocks({
          cts_hash: doc.cts_hash,
          blocks: canonical.blocks.map((b) => ({
            block_index: b.block_index,
            chapter_index: b.chapter_index,
            text: b.text,
          })),
        });
      }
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
