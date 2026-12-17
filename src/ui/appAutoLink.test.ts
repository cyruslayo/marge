// @vitest-environment happy-dom
/**
 * App-level companion auto-link: fresh storage re-read, strict author
 * matching, no re-linking already-linked records, and fresh local state.
 */
import { describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress, StoredReadingRecord } from '../workers/rpcTypes';

vi.mock('../workers/workerClient', () => ({
  storageClient: {},
  mediaClient: {},
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

import {
  autoLinkCompanionForDocument,
  findAutoLinkCompanion,
} from './App';

function doc(overrides: Partial<StoredDocumentWithProgress> = {}): StoredDocumentWithProgress {
  return {
    cts_hash: 'doc-b',
    title: 'Emma',
    opfs_cts_path: '/docs/doc-b.cts.json',
    total_blocks: 10,
    shingle_signature: [],
    created_at: 1000,
    high_water_block: 0,
    high_water_offset: 0,
    progress_updated_at: 1000,
    author: 'Jane Austen',
    language: 'en',
    cover_asset_id: null,
    progress_pct: null,
    finished_at: null,
    last_opened_at: null,
    ...overrides,
  };
}

function record(overrides: Partial<StoredReadingRecord> = {}): StoredReadingRecord {
  return {
    id: 'reading:fp:emma',
    title: 'Emma',
    author: 'Jane Austen',
    identifiers: null,
    linked_doc_hash: null,
    cover_asset_id: null,
    cover_style: null,
    status: 'reading',
    source_progress: null,
    import_source_id: 'import-source:readwise-csv',
    created_at: 1000,
    updated_at: 2000,
    hlc: 'h1',
    deleted_at: null,
    highlight_count: 2,
    placed_highlight_count: 0,
    linked_document_title: null,
    linked_document_available: false,
    ...overrides,
  };
}

function typedLinkMock() {
  return vi.fn(
    async (_args: {
      record: StoredReadingRecord;
      doc: StoredDocumentWithProgress;
      authorId: string;
    }) => undefined
  );
}

describe('findAutoLinkCompanion', () => {
  it('requires both titles and authors to match', () => {
    expect(findAutoLinkCompanion([record()], doc())?.id).toBe('reading:fp:emma');
    expect(findAutoLinkCompanion([record({ author: 'Someone Else' })], doc())).toBeNull();
    expect(findAutoLinkCompanion([record({ author: null })], doc())).toBeNull();
    expect(findAutoLinkCompanion([record()], doc({ author: null }))).toBeNull();
    expect(findAutoLinkCompanion([record()], doc({ author: '   ' }))).toBeNull();
  });

  it('never returns linked, unsorted, or ambiguous records', () => {
    expect(findAutoLinkCompanion([record({ linked_doc_hash: 'doc-a' })], doc())).toBeNull();
    expect(findAutoLinkCompanion([record({ id: 'reading:unsorted' })], doc())).toBeNull();
    expect(findAutoLinkCompanion([record({ id: 'r1' }), record({ id: 'r2' })], doc())).toBeNull();
  });
});

describe('autoLinkCompanionForDocument', () => {
  it('skips a stale snapshot when fresh storage already links the record to another book', async () => {
    // The caller's mount-time snapshot still showed linked_doc_hash: null,
    // but the record was linked manually to Doc A; new same-title Doc B arrives.
    const staleSnapshot = [record({ linked_doc_hash: null })];
    expect(staleSnapshot[0].linked_doc_hash).toBeNull();
    const freshLinkedToA = record({
      linked_doc_hash: 'doc-a',
      linked_document_available: true,
      linked_document_title: 'Emma',
    });
    const linkRecord = typedLinkMock();

    const outcome = await autoLinkCompanionForDocument({
      doc: doc({ cts_hash: 'doc-b', title: 'Emma', author: 'Jane Austen' }),
      authorId: 'reader-me',
      listRecords: async () => [freshLinkedToA],
      linkRecord,
    });

    expect(outcome.linked).toBe(false);
    expect(outcome.reason).toBe('no_unique_match');
    expect(outcome.recordId).toBeNull();
    expect(linkRecord).not.toHaveBeenCalled();
    expect(outcome.records).toEqual([freshLinkedToA]);
    expect(outcome.records?.[0].linked_doc_hash).toBe('doc-a');
  });

  it('does not auto-link when either author is missing', async () => {
    const linkRecord = typedLinkMock();
    const noRecordAuthor = await autoLinkCompanionForDocument({
      doc: doc({ author: 'Jane Austen' }),
      authorId: 'reader-me',
      listRecords: async () => [record({ author: null })],
      linkRecord,
    });
    expect(noRecordAuthor.linked).toBe(false);
    expect(noRecordAuthor.reason).toBe('no_unique_match');

    const noDocAuthor = await autoLinkCompanionForDocument({
      doc: doc({ author: null }),
      authorId: 'reader-me',
      listRecords: async () => [record({ author: 'Jane Austen' })],
      linkRecord,
    });
    expect(noDocAuthor.linked).toBe(false);
    expect(noDocAuthor.reason).toBe('no_unique_match');

    const bothMissing = await autoLinkCompanionForDocument({
      doc: doc({ author: null }),
      authorId: 'reader-me',
      listRecords: async () => [record({ author: null })],
      linkRecord,
    });
    expect(bothMissing.linked).toBe(false);
    expect(linkRecord).not.toHaveBeenCalled();
  });

  it('links a uniquely title+author matching unlinked record and returns fresh state', async () => {
    const unlinked = record();
    const linkRecord = typedLinkMock();
    const targetDoc = doc({ cts_hash: 'doc-b', title: 'Emma', author: '  jane  AUSTEN ' });

    const outcome = await autoLinkCompanionForDocument({
      doc: targetDoc,
      authorId: 'reader-me',
      listRecords: async () => [record({ id: 'other', title: 'Persuasion', author: 'Jane Austen' }), unlinked],
      linkRecord,
    });

    expect(outcome.linked).toBe(true);
    expect(outcome.recordId).toBe('reading:fp:emma');
    expect(linkRecord).toHaveBeenCalledTimes(1);
    expect(linkRecord.mock.calls[0][0]).toEqual({
      record: unlinked,
      doc: targetDoc,
      authorId: 'reader-me',
    });
    expect(outcome.records?.find((r) => r.id === 'reading:fp:emma')).toMatchObject({
      linked_doc_hash: 'doc-b',
      linked_document_available: true,
    });
  });

  it('skips when storage is unavailable or the effect was cancelled', async () => {
    const linkRecord = typedLinkMock();
    const unavailable = await autoLinkCompanionForDocument({
      doc: doc(),
      authorId: 'reader-me',
      listRecords: async () => {
        throw new Error('offline');
      },
      linkRecord,
    });
    expect(unavailable).toMatchObject({
      linked: false,
      reason: 'storage_unavailable',
      records: null,
    });

    const cancelled = await autoLinkCompanionForDocument({
      doc: doc(),
      authorId: 'reader-me',
      listRecords: async () => [record()],
      linkRecord,
      isCancelled: () => true,
    });
    expect(cancelled.linked).toBe(false);
    expect(cancelled.reason).toBe('cancelled');
    expect(cancelled.records).toEqual([record()]);
    expect(linkRecord).not.toHaveBeenCalled();
  });
});
