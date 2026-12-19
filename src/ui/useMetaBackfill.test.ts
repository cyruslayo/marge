import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  missing: [] as string[],
  docs: [] as Array<{ cts_hash: string; opfs_cts_path: string }>,
  indexed: new Set<string>(),
  failRead: new Set<string>(),
  reads: [] as string[],
  metaWrites: [] as string[],
  indexWrites: [] as string[],
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: {
    listDocumentsMissingMeta: async () => h.missing,
    listDocuments: async () => h.docs,
    isDocumentIndexed: async ({ cts_hash }: { cts_hash: string }) => h.indexed.has(cts_hash),
    indexDocumentBlocks: async ({ cts_hash }: { cts_hash: string }) => {
      h.indexWrites.push(cts_hash);
      h.indexed.add(cts_hash);
      return { indexed: 1 };
    },
    upsertDocumentMeta: async ({ cts_hash }: { cts_hash: string }) => {
      h.metaWrites.push(cts_hash);
      return { ok: true };
    },
  },
  mediaClient: {
    readCanonicalDocument: async (path: string) => {
      const hash = path.replace('/docs/', '').replace('.cts.json', '');
      h.reads.push(hash);
      if (h.failRead.has(hash)) throw new Error('unreadable');
      return {
        author: 'A. Author',
        language: 'en',
        cover_asset_id: null,
        blocks: [{ block_index: 0, chapter_index: 0, text: `text of ${hash}` }],
      };
    },
  },
}));

import { backfillDocumentMeta } from './useMetaBackfill';

const doc = (hash: string) => ({ cts_hash: hash, opfs_cts_path: `/docs/${hash}.cts.json` });

describe('backfillDocumentMeta', () => {
  beforeEach(() => {
    h.missing = [];
    h.docs = [];
    h.indexed = new Set();
    h.failRead = new Set();
    h.reads = [];
    h.metaWrites = [];
    h.indexWrites = [];
  });

  it('indexes a book with metadata but no text index, even when no metadata is missing', async () => {
    h.docs = [doc('book-a')];
    const refresh = vi.fn(async () => {});

    const written = await backfillDocumentMeta(refresh);

    expect(h.indexWrites).toEqual(['book-a']);
    expect(written).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does not read the canonical document for a book that is already indexed and has metadata', async () => {
    h.docs = [doc('book-a')];
    h.indexed.add('book-a');

    await backfillDocumentMeta(async () => {});

    expect(h.reads).toEqual([]);
    expect(h.indexWrites).toEqual([]);
    expect(h.metaWrites).toEqual([]);
  });

  it('keeps indexing the next book when one book fails', async () => {
    h.docs = [doc('bad-book'), doc('good-book')];
    h.failRead.add('bad-book');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await backfillDocumentMeta(async () => {});

    expect(h.indexWrites).toEqual(['good-book']);
    warn.mockRestore();
  });

  it('does not call refresh when only indexing happened', async () => {
    h.docs = [doc('book-a')];
    const refresh = vi.fn(async () => {});

    await backfillDocumentMeta(refresh);

    expect(h.indexWrites).toEqual(['book-a']);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('writes metadata, indexes, and refreshes when metadata was missing', async () => {
    h.missing = ['book-a'];
    h.docs = [doc('book-a')];
    const refresh = vi.fn(async () => {});

    const written = await backfillDocumentMeta(refresh);

    expect(written).toBe(1);
    expect(h.metaWrites).toEqual(['book-a']);
    expect(h.indexWrites).toEqual(['book-a']);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
