import type { CanonicalDocument } from '../core/types';
import type { storageClient } from '../workers/workerClient';

/**
 * Writes a book's blocks into the search index (blocks_fts). Skipped when the client has no
 * indexDocumentBlocks. A failure is logged, not thrown: the book is already on the shelf,
 * and the next page load's backfill retries it.
 */
export async function indexDocumentText(
  storage: Partial<Pick<typeof storageClient, 'indexDocumentBlocks'>>,
  ctsHash: string,
  canonical: Pick<CanonicalDocument, 'blocks'>
): Promise<void> {
  if (typeof storage.indexDocumentBlocks !== 'function') return;
  try {
    await storage.indexDocumentBlocks({
      cts_hash: ctsHash,
      blocks: canonical.blocks.map((b) => ({
        block_index: b.block_index,
        chapter_index: b.chapter_index,
        text: b.text,
      })),
    });
  } catch (err) {
    console.warn(`Failed to index text for ${ctsHash}:`, err);
  }
}
