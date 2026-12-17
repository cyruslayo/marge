// @vitest-environment node
/**
 * Capture save flow: placed projections for linked books, quote-only for
 * companions/Unsorted, note-only captures, idempotent retries, matching
 * ambiguity, and source-metadata sanitization.
 */
import { describe, expect, it } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import { PERSONAL_GROUP_ID, type StoredDocumentWithProgress, type StoredImportedHighlight, type StoredReadingRecord } from '../workers/rpcTypes';
import {
  UNSORTED_RECORD_ID,
  alignCaptureCandidates,
  captureImportBatchId,
  captureMatchFromCandidates,
  findCaptureCandidates,
  documentCaptureRecordId,
  prepareCaptureCommit,
  syntheticRecordForDocument,
  type FinalizedCapture,
} from './captureFlow';
import { sourceBadgeForKind, sourceLabelForKind } from './readingImportFlow';

const NOW = 1_700_000_000_000;
let hlcCounter = 0;
const tickHlc = (now: number) => String(now).padStart(15, '0') + '-0000-test' + hlcCounter++;

function canonDoc(hash: string, blockTexts: string[]): CanonicalDocument {
  return {
    cts_hash: hash,
    title: hash,
    shingle_signature: [],
    total_blocks: blockTexts.length,
    blocks: blockTexts.map((text, i) => ({
      block_index: i,
      text,
      normalized_text: text,
      chapter_index: 0,
    })),
    chapters: [{ chapter_index: 0, title: 'Chapter One', start_block: 0 }],
  } as CanonicalDocument;
}

const DUNE = canonDoc('doc-dune', [
  'Chapter One begins here in the desert.',
  'I must not fear. Fear is the mind-killer. It is a journey.',
  'The journey continues',
  'across the quiet shore today.',
]);
const OTHER = canonDoc('doc-other', ['An entirely different opening.', 'I must not fear. Fear is the mind-killer. Also here.']);

function record(overrides: Partial<StoredReadingRecord> & { id: string }): StoredReadingRecord {
  return {
    title: 'Dune',
    author: 'Frank Herbert',
    identifiers: null,
    linked_doc_hash: 'doc-dune',
    cover_asset_id: null,
    cover_style: null,
    status: 'reading',
    source_progress: null,
    import_source_id: 'import-source:readwise-csv',
    created_at: NOW - 1000,
    updated_at: NOW - 1000,
    hlc: 'old',
    deleted_at: null,
    highlight_count: 0,
    placed_highlight_count: 0,
    linked_document_title: 'Dune',
    linked_document_available: true,
    ...overrides,
  };
}

function capture(overrides: Partial<FinalizedCapture> = {}): FinalizedCapture {
  return {
    captureId: 'cap-1',
    mode: 'text',
    quote: 'I must not fear. Fear is the mind-killer.',
    note: 'my thought',
    targetRecordId: 'reading:dune',
    ...overrides,
  };
}

function prepare(args: Partial<Parameters<typeof prepareCaptureCommit>[0]> & { capture?: FinalizedCapture } = {}) {
  return prepareCaptureCommit({
    capture: capture(),
    targetRecord: record({ id: 'reading:dune' }),
    canonicalDoc: DUNE,
    authorId: 'reader-me',
    batchId: 'batch-1',
    now: NOW,
    tickHlc,
    ...args,
  });
}

describe('prepareCaptureCommit', () => {
  it('materializes a placed projection for a linked book, note on the first segment', () => {
    const out = prepare();
    expect(out.alignmentStatus).toBe('placed');
    expect(out.recordId).toBe('reading:dune');
    expect(out.highlightId).toBe('capture:cap-1');
    expect(out.input.annotation_projections).toHaveLength(1);
    const proj = out.input.annotation_projections![0];
    expect(proj.id).toBe('capture:cap-1:0');
    expect(proj.group_id).toBe(PERSONAL_GROUP_ID);
    expect(proj.doc_hash).toBe('doc-dune');
    expect(proj.body_text).toBe('my thought');
    expect(proj.anchor.exact).toContain('I must not fear');
    const h = out.input.imported_highlights![0];
    expect(h.materialized_annotation_ids).toEqual(['capture:cap-1:0']);
    expect(h.alignment?.status).toBe('placed');
    expect(h.kind).toBe('highlight');
    expect(h.dedupe_key).toBe('capture:cap-1');
    // book record is patch-only: title/link/progress untouched
    expect(out.input.reading_records).toEqual([{ id: 'reading:dune', updated_at: NOW }]);
  });

  it('spans multiple blocks with one projection per segment', () => {
    const out = prepare({ capture: capture({ quote: 'The journey continues across the quiet shore today.' }) });
    expect(out.alignmentStatus).toBe('placed');
    expect(out.materializedAnnotationIds).toEqual(['capture:cap-1:0', 'capture:cap-1:1']);
    expect(out.input.annotation_projections?.[1].body_text).toBeUndefined();
  });

  it('saves quote-only for a companion target (no linked doc, no projections)', () => {
    const companion = record({ id: 'reading:dune', linked_doc_hash: null, linked_document_available: false });
    const out = prepare({ targetRecord: companion, canonicalDoc: null });
    expect(out.alignmentStatus).toBe('quote_only');
    expect(out.input.annotation_projections).toEqual([]);
    expect(out.input.imported_highlights![0].alignment?.reasons).toContain('no_linked_document');
    expect(out.input.imported_highlights![0].materialized_annotation_ids).toEqual([]);
  });

  it('creates/reuses the Unsorted record and saves quote-only there', () => {
    const out = prepare({ capture: capture({ targetRecordId: null }), targetRecord: null, canonicalDoc: null });
    expect(out.recordId).toBe(UNSORTED_RECORD_ID);
    expect(out.alignmentStatus).toBe('quote_only');
    expect(out.input.annotation_projections).toEqual([]);
    const rec = out.input.reading_records![0];
    expect(rec.id).toBe(UNSORTED_RECORD_ID);
    expect(rec.title).toBe('Unsorted captures');
    expect(rec.linked_doc_hash).toBeNull();
    expect(rec.cover_style).toBeTruthy();
    expect(out.input.imported_highlights![0].record_id).toBe(UNSORTED_RECORD_ID);
  });

  it('saves a quote-less note as a note-only, quote-only highlight', () => {
    const out = prepare({ capture: capture({ quote: '', note: 'just a thought' }) });
    expect(out.input.imported_highlights![0].kind).toBe('note');
    expect(out.input.imported_highlights![0].quote).toBeNull();
    expect(out.alignmentStatus).toBe('quote_only');
    expect(out.input.annotation_projections).toEqual([]);
  });

  it('rejects an empty capture and oversized text', () => {
    expect(() => prepare({ capture: capture({ quote: ' ', note: '' }) })).toThrow();
    expect(() => prepare({ capture: capture({ quote: 'x'.repeat(10_001) }) })).toThrow();
  });

  it('is idempotent across retries: same captureId, new batch, same identity', () => {
    const first = prepare({ batchId: 'batch-a' });
    const second = prepare({ batchId: 'batch-b' });
    expect(second.highlightId).toBe(first.highlightId);
    expect(second.dedupeKey).toBe(first.dedupeKey);
    expect(second.materializedAnnotationIds).toEqual(first.materializedAnnotationIds);
    expect(second.input.imported_highlights![0].id).toBe(first.input.imported_highlights![0].id);
    expect(second.input.batch_id).toBe('batch-b');
  });

  it('derives a stable batch id from the captureId for retries', () => {
    const batchId = captureImportBatchId('cap-1');
    expect(batchId).toBe(captureImportBatchId(' cap-1 '));
    expect(batchId).not.toBe(captureImportBatchId('cap-2'));
    const first = prepare({ batchId });
    const retry = prepare({ batchId: captureImportBatchId('cap-1') });
    expect(first.input.batch_id).toBe(batchId);
    expect(retry.input.batch_id).toBe(batchId);
    expect(retry.highlightId).toBe(first.highlightId);
    expect(() => captureImportBatchId('  ')).toThrow();
  });

  it('refuses to move a capture already saved to a different record', () => {
    const existing = {
      id: 'capture:cap-1',
      record_id: 'reading:other',
      dedupe_key: 'capture:cap-1',
    } as StoredImportedHighlight;
    expect(() => prepare({ existingHighlights: [existing] })).toThrow(/different book/);
  });

  it('stamps voice/text/share source metadata and sanitizes the source URL/title', () => {
    const voice = prepare({
      capture: capture({ mode: 'voice', sourceUrl: 'https://example.com/page#frag', sourceTitle: 'A <b>Title</b>', provider: 'whisper-local' }),
    });
    expect(voice.input.source?.id).toBe('import-source:capture-voice');
    expect(voice.input.source?.kind).toBe('capture-voice');
    expect(voice.input.source?.label).toBe('Voice capture');
    const prov = voice.input.imported_highlights![0].provenance!;
    expect(prov).toMatchObject({ mode: 'voice', captureId: 'cap-1', sourceUrl: 'https://example.com/page', provider: 'whisper-local' });
    expect(String(prov.sourceTitle)).not.toContain('<b>');

    const evil = prepare({
      capture: capture({ mode: 'share', sourceUrl: 'javascript:alert(1)', sourceTitle: 'x' }),
    });
    expect(evil.input.source?.id).toBe('import-source:capture-share');
    expect(evil.input.source?.kind).toBe('capture-share');
    expect(evil.input.imported_highlights![0].provenance).not.toHaveProperty('sourceUrl');
  });

  it('creates a synthesized record for a plain document target in the same batch', () => {
    const synth = syntheticRecordForDocument({
      cts_hash: 'doc-dune',
      title: 'Dune',
      opfs_cts_path: '/docs/doc-dune.cts.json',
      total_blocks: 4,
      shingle_signature: [],
      created_at: NOW - 5000,
      high_water_block: 0,
      high_water_offset: 0,
      progress_updated_at: NOW - 5000,
      author: 'Frank Herbert',
      language: null,
      cover_asset_id: null,
      progress_pct: null,
      finished_at: null,
      last_opened_at: null,
    });
    const out = prepare({
      capture: capture({ targetRecordId: documentCaptureRecordId('doc-dune') }),
      targetRecord: synth,
      createTargetRecord: true,
    });
    expect(out.alignmentStatus).toBe('placed');
    expect(out.input.reading_records![0]).toMatchObject({
      id: 'reading:doc:doc-dune',
      title: 'Dune',
      linked_doc_hash: 'doc-dune',
    });
    expect(out.input.annotation_projections).toHaveLength(1);
  });

  it('exposes friendly labels/badges for capture kinds', () => {
    expect(sourceLabelForKind('capture-voice')).toBe('Voice capture');
    expect(sourceLabelForKind('capture-text')).toBe('Typed capture');
    expect(sourceLabelForKind('capture-share')).toBe('Shared to Marge');
    expect(sourceBadgeForKind('capture-voice')).toBe('Voice capture');
    expect(sourceBadgeForKind('capture-text')).toBe('Capture');
    expect(sourceBadgeForKind('capture-share')).toBe('Capture');
    expect(sourceBadgeForKind('kindle-clippings')).toBe('Kindle');
  });
});

describe('matching', () => {
  it('aligns across books and reports placed evidence with confidence', () => {
    const records = [
      record({ id: 'reading:dune' }),
      record({ id: 'reading:other', title: 'Other Book', linked_doc_hash: 'doc-other', linked_document_title: 'Other Book' }),
      record({ id: UNSORTED_RECORD_ID, title: 'Unsorted captures', linked_doc_hash: null }),
    ];
    const docs = new Map([['doc-dune', DUNE], ['doc-other', OTHER]]);
    const candidates = alignCaptureCandidates({ quote: 'I must not fear. Fear is the mind-killer.', records, canonicalDocsByHash: docs });
    expect(candidates.map((c) => c.recordId)).not.toContain(UNSORTED_RECORD_ID);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].status).toBe('placed');
    expect(candidates[0].label).toBe('Found in this book');
    expect(candidates[0].confidence).toBeGreaterThan(0);
  });

  it('never resolves two placed books to a single auto-pick', () => {
    const records = [
      record({ id: 'reading:dune' }),
      record({ id: 'reading:other', title: 'Other', linked_doc_hash: 'doc-other' }),
    ];
    const docs = new Map([['doc-dune', DUNE], ['doc-other', OTHER]]);
    const candidates = alignCaptureCandidates({ quote: 'I must not fear. Fear is the mind-killer.', records, canonicalDocsByHash: docs });
    const match = captureMatchFromCandidates(candidates);
    expect(match.kind).toBe('ambiguous');
    if (match.kind === 'ambiguous') expect(match.candidates).toHaveLength(2);
  });

  it('single placed book resolves placed; no placed evidence resolves no_match', () => {
    const docs = new Map([['doc-dune', DUNE]]);
    const one = alignCaptureCandidates({ quote: 'I must not fear. Fear is the mind-killer.', records: [record({ id: 'reading:dune' })], canonicalDocsByHash: docs });
    expect(captureMatchFromCandidates(one)).toMatchObject({ kind: 'placed', candidate: { bookId: 'reading:dune' } });
    const none = alignCaptureCandidates({ quote: 'Words nowhere in any book at all zzz', records: [record({ id: 'reading:dune' })], canonicalDocsByHash: docs });
    expect(captureMatchFromCandidates(none)).toEqual({ kind: 'no_match' });
  });

  it('searches plain documents without a reading record, without duplicating covered ones', async () => {
    const docMeta = { cts_hash: 'doc-dune', title: 'Dune', opfs_cts_path: '/x.cts.json' } as StoredDocumentWithProgress;
    const docOnly = await findCaptureCandidates({
      quote: 'I must not fear. Fear is the mind-killer.',
      records: [],
      documents: [docMeta],
      loadCanonicalDoc: async () => DUNE,
    });
    expect(docOnly).toHaveLength(1);
    expect(docOnly[0].recordId).toBe('reading:doc:doc-dune');
    expect(docOnly[0].status).toBe('placed');

    const covered = await findCaptureCandidates({
      quote: 'I must not fear. Fear is the mind-killer.',
      records: [record({ id: 'reading:dune' })],
      documents: [docMeta],
      loadCanonicalDoc: async () => DUNE,
    });
    expect(covered).toHaveLength(1);
    expect(covered[0].recordId).toBe('reading:dune');
  });

  it('loads documents best-effort and skips failures', async () => {
    const docMeta = { cts_hash: 'doc-dune', opfs_cts_path: '/x.cts.json' } as StoredDocumentWithProgress;
    const broken = { cts_hash: 'doc-other', opfs_cts_path: '/y.cts.json' } as StoredDocumentWithProgress;
    const candidates = await findCaptureCandidates({
      quote: 'I must not fear. Fear is the mind-killer.',
      records: [
        record({ id: 'reading:dune' }),
        record({ id: 'reading:other', title: 'Other', linked_doc_hash: 'doc-other' }),
      ],
      documents: [docMeta, broken],
      loadCanonicalDoc: async (doc) => {
        if (doc.cts_hash === 'doc-other') throw new Error('unreadable');
        return DUNE;
      },
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].recordId).toBe('reading:dune');
  });
});
