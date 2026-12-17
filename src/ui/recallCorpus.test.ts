import { describe, expect, it } from 'vitest';
import type {
  StoredImportedHighlight,
  StoredReadingRecord,
  VisibleAnnotation,
} from '../workers/rpcTypes';
import { buildRecallCorpus, type RecallCorpusEntry } from './recallCorpus';

function record(patch: Partial<StoredReadingRecord> = {}): StoredReadingRecord {
  return {
    id: 'rec-1',
    title: 'The Left Hand of Darkness',
    author: 'Ursula K. Le Guin',
    identifiers: null,
    linked_doc_hash: 'doc-hash-1',
    cover_asset_id: null,
    cover_style: null,
    status: 'finished',
    source_progress: null,
    import_source_id: 'import-source:kindle-clippings',
    created_at: 1000,
    updated_at: 2000,
    hlc: null,
    deleted_at: null,
    highlight_count: 3,
    placed_highlight_count: 1,
    linked_document_title: 'The Left Hand of Darkness',
    linked_document_available: true,
    ...patch,
  };
}

function highlight(patch: Partial<StoredImportedHighlight> = {}): StoredImportedHighlight {
  return {
    id: 'hl-1',
    record_id: 'rec-1',
    import_source_id: 'import-source:kindle-clippings',
    batch_id: null,
    external_key: null,
    dedupe_key: 'hl-1',
    kind: 'highlight',
    quote: 'Light is the left hand of darkness',
    note: 'remember this',
    location: 'Chapter 5',
    location_start: null,
    location_end: null,
    page: null,
    chapter: 'Chapter 5 · Darkness',
    color: null,
    source_created_at: '2024-01-02T03:04:05.000Z',
    source_updated_at: null,
    provenance: null,
    alignment: {
      status: 'placed',
      method: 'exact',
      confidence: 1,
      segments: [{ block_index: 42, start_offset: 0, end_offset: 10, method: 'exact', confidence: 1 }],
    },
    materialized_annotation_ids: ['ann-materialized'],
    pinned_placement: false,
    user_edited_fields: [],
    source_removed_at: null,
    created_at: 5000,
    updated_at: 6000,
    hlc: null,
    ...patch,
  };
}

function annotation(patch: Partial<VisibleAnnotation> = {}): VisibleAnnotation {
  const base: VisibleAnnotation = {
    id: 'ann-1',
    doc_hash: 'doc-hash-1',
    group_id: 'local-circle',
    author_id: 'reader-me',
    type: 'highlight',
    anchor: {
      source_cts_hash: 'doc-hash-1',
      block_index: 7,
      start_offset: 0,
      end_offset: 5,
      relative_progress: 0,
      exact: 'a native highlighted passage about winter',
      prefix: '',
      suffix: '',
    },
    created_at: 7000,
    sync_status: 'local',
    local_doc_hash: 'doc-hash-1',
    local_block_index: 7,
    local_start_offset: 0,
    local_end_offset: 5,
    resolution_status: 'exact',
    ...patch,
  };
  return base;
}

function ids(entries: RecallCorpusEntry[]): string[] {
  return entries.map((e) => e.item.id);
}

describe('recall corpus: imported highlights', () => {
  it('maps a placed highlight with book, chapter, location and a block locator', () => {
    const entries = buildRecallCorpus({
      records: [record()],
      highlightsByRecord: { 'rec-1': [highlight()] },
      annotations: [],
      viewerIds: ['reader-me'],
    });
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.item.id).toBe('imported:hl-1');
    expect(entry.item.kind).toBe('highlight');
    expect(entry.item.bookId).toBe('doc-hash-1');
    expect(entry.item.bookTitle).toBe('The Left Hand of Darkness');
    expect(entry.item.chapter).toBe('Chapter 5 · Darkness');
    expect(entry.item.text).toBe('Light is the left hand of darkness');
    expect(entry.item.note).toBe('remember this');
    expect(entry.locator.docHash).toBe('doc-hash-1');
    expect(entry.locator.blockIndex).toBe(42);
    expect(entry.locator.alignmentStatus).toBe('placed');
    expect(entry.item.companion).toBeUndefined();
  });

  it('includes quote-only, needs-review and source-removed highlights', () => {
    const entries = buildRecallCorpus({
      records: [record()],
      highlightsByRecord: {
        'rec-1': [
          highlight({ id: 'hl-quote', dedupe_key: 'hl-quote', alignment: { status: 'quote_only', method: 'none', confidence: 0, segments: [] } }),
          highlight({
            id: 'hl-review',
            dedupe_key: 'hl-review',
            alignment: { status: 'needs_review', method: 'fuzzy', confidence: 0.4, segments: [] },
            source_removed_at: 9000,
          }),
        ],
      },
      annotations: [],
      viewerIds: ['reader-me'],
    });
    expect(ids(entries)).toEqual(['imported:hl-quote', 'imported:hl-review']);
    expect(entries[1]!.locator.sourceRemoved).toBe(true);
    expect(entries[1]!.locator.alignmentStatus).toBe('needs_review');
  });

  it('skips empty highlights and highlights of deleted records', () => {
    const entries = buildRecallCorpus({
      records: [record(), record({ id: 'rec-deleted', deleted_at: 123 })],
      highlightsByRecord: {
        'rec-1': [
          highlight({ id: 'hl-empty', dedupe_key: 'hl-empty', quote: '  ', note: null }),
          highlight({ id: 'hl-ok', dedupe_key: 'hl-ok' }),
        ],
        'rec-deleted': [highlight({ id: 'hl-gone', record_id: 'rec-deleted', dedupe_key: 'hl-gone' })],
      },
      annotations: [],
      viewerIds: ['reader-me'],
    });
    expect(ids(entries)).toEqual(['imported:hl-ok']);
  });

  it('maps unsorted captures as capture kind, never companion', () => {
    const entries = buildRecallCorpus({
      records: [
        record({
          id: 'reading:unsorted',
          title: 'Unsorted captures',
          linked_doc_hash: null,
          linked_document_available: false,
          import_source_id: 'import-source:capture-text',
        }),
      ],
      highlightsByRecord: {
        'reading:unsorted': [highlight({ id: 'cap-1', record_id: 'reading:unsorted', dedupe_key: 'cap-1' })],
      },
      annotations: [],
      viewerIds: ['reader-me'],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.item.kind).toBe('capture');
    expect(entries[0]!.item.bookTitle).toBe('Unsorted captures');
    expect(entries[0]!.item.companion).toBeUndefined();
    expect(entries[0]!.locator.docHash).toBeUndefined();
  });

  it('flags unlinked companion books as companion items', () => {
    const entries = buildRecallCorpus({
      records: [record({ linked_doc_hash: null, linked_document_available: false })],
      highlightsByRecord: { 'rec-1': [highlight()] },
      annotations: [],
      viewerIds: ['reader-me'],
    });
    expect(entries[0]!.item.companion).toBe(true);
    expect(entries[0]!.item.bookId).toBeUndefined();
  });
});

describe('recall corpus: native annotations', () => {
  it('includes own native annotations with doc title and block locator', () => {
    const entries = buildRecallCorpus({
      records: [],
      highlightsByRecord: {},
      annotations: [annotation({ doc_title: undefined } as Partial<VisibleAnnotation>)],
      viewerIds: ['reader-me'],
      documents: [
        {
          cts_hash: 'doc-hash-1',
          title: 'Doc Title From Shelf',
          opfs_cts_path: 'x',
          total_blocks: 1,
          shingle_signature: [],
          created_at: 0,
          high_water_block: 0,
          high_water_offset: 0,
          progress_updated_at: 0,
          author: null,
          language: null,
          cover_asset_id: null,
          progress_pct: null,
          finished_at: null,
          last_opened_at: null,
        } as never,
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.item.id).toBe('note:ann-1');
    expect(entries[0]!.item.bookTitle).toBe('Doc Title From Shelf');
    expect(entries[0]!.locator.blockIndex).toBe(7);
  });

  it('skips other people’s circle annotations but keeps own-author circle notes', () => {
    const entries = buildRecallCorpus({
      records: [],
      highlightsByRecord: {},
      annotations: [
        annotation({ id: 'ann-other', author_id: 'reader-friend', group_id: 'circle-9' }),
        annotation({ id: 'ann-mine', author_id: 'reader-me', group_id: 'circle-9' }),
        annotation({ id: 'ann-personal-other-id', author_id: 'reader-old-device', group_id: 'local-circle' }),
      ],
      viewerIds: ['reader-me'],
    });
    expect(ids(entries)).toEqual(['note:ann-mine', 'note:ann-personal-other-id']);
  });

  it('does not duplicate materialized projections or synthetic imported entries', () => {
    const entries = buildRecallCorpus({
      records: [record()],
      highlightsByRecord: { 'rec-1': [highlight()] },
      annotations: [
        annotation({ id: 'ann-materialized' }),
        annotation({
          id: 'imported-highlight:hl-1',
          anchor: { source_cts_hash: 'doc-hash-1', block_index: -1, start_offset: 0, end_offset: 0, relative_progress: 0, exact: 'Light is the left hand of darkness', prefix: '', suffix: '' },
          body_text: 'remember this',
        }),
        // Same normalized (book, text, note) as the imported highlight under a fresh id.
        annotation({
          id: 'ann-copy',
          type: 'highlight',
          body_text: 'remember this',
          anchor: { source_cts_hash: 'doc-hash-1', block_index: 42, start_offset: 0, end_offset: 5, relative_progress: 0, exact: 'Light is the LEFT hand of darkness', prefix: '', suffix: '' },
        }),
      ],
      viewerIds: ['reader-me'],
    });
    expect(ids(entries)).toEqual(['imported:hl-1']);
  });

  it('is deterministic regardless of input order', () => {
    const a = annotation({ id: 'ann-b' });
    const b = annotation({ id: 'ann-a' });
    const first = buildRecallCorpus({ records: [], highlightsByRecord: {}, annotations: [a, b], viewerIds: ['reader-me'] });
    const second = buildRecallCorpus({ records: [], highlightsByRecord: {}, annotations: [b, a], viewerIds: ['reader-me'] });
    expect(ids(first)).toEqual(ids(second));
    expect(ids(first)).toEqual(['note:ann-a', 'note:ann-b']);
  });
});