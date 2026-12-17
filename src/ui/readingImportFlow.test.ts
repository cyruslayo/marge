// @vitest-environment node
/**
 * Import preparation: linked books materialize personal annotations,
 * companions stay quote-only, re-imports dedupe to stable ids, and
 * nothing links automatically on medium confidence.
 */
import { describe, expect, it } from 'vitest';
import {
  ADAPTER_CAPABILITIES,
  type BookCandidate,
  type ParsedBook,
  type ParsedImport,
} from '../core/readingImport';
import { KINDLE_CLIPPINGS } from '../core/readingImport/fixtures';
import type { CanonicalDocument } from '../core/types';
import type {
  ImportedHighlightInput,
  StoredImportedHighlight,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import {
  companionRecordIdForBook,
  importedHighlightToSyntheticAnnotation,
  initialChoiceForBook,
  isImportedSyntheticId,
  mapImportColor,
  newImportBatchId,
  parseReadingImportFile,
  prepareLinkAlignment,
  prepareReadingImport,
  summarizeParsedImport,
  unrepresentedImportedHighlights,
  type BookChoiceState,
} from './readingImportFlow';

const NOW = 1_700_000_000_000;
let hlcCounter = 0;
const tickHlc = (now: number) => String(now).padStart(15, '0') + "-0000-test" + hlcCounter++;

function canonDoc(
  hash: string,
  title: string,
  author: string | undefined,
  blockTexts: string[]
): CanonicalDocument {
  return {
    cts_hash: hash,
    title,
    author,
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

const DUNE_DOC = canonDoc('doc-dune', 'Dune', 'Frank Herbert', [
  'Chapter One begins here in the desert.',
  'I must not fear. Fear is the mind-killer. It is a journey.',
  'Fear is the little-death that brings total obliteration in the end.',
  'The journey continues',
  'across the quiet shore today.',
]);

function duneBook(overrides: Partial<ParsedBook> = {}): ParsedBook {
  return {
    title: 'Dune',
    author: 'Frank Herbert',
    progress: 0.62,
    highlights: [
      {
        kind: 'highlight',
        quote: 'I must not fear. Fear is the mind-killer.',
        note: 'My margin thought on fear',
        color: 'yellow',
        location: 'Location 88-90',
        locationStart: 88,
        locationEnd: 90,
        chapter: 'Chapter One',
        createdAt: '2024-03-04T09:00:00.000Z',
      },
      {
        kind: 'highlight',
        quote: 'Fear is the little-death that brings total obliteration',
        color: 'blue',
        locationStart: 91,
        locationEnd: 93,
        createdAt: '2024-03-04T09:01:00.000Z',
      },
    ],
    ...overrides,
  };
}

function parsedImport(books: ParsedBook[]): ParsedImport {
  return {
    sourceKind: 'readwise-csv',
    books,
    capabilities: ADAPTER_CAPABILITIES['readwise-csv'],
  };
}

function prepare(args: {
  parsed: ParsedImport;
  choices: Map<number, BookChoiceState>;
  docs?: CanonicalDocument[];
  existingRecords?: StoredReadingRecord[];
  existingHighlights?: Map<string, StoredImportedHighlight[]>;
  batchId?: string;
}) {
  return prepareReadingImport({
    parsed: args.parsed,
    choices: args.choices,
    canonicalDocsByHash: new Map((args.docs ?? []).map((d) => [d.cts_hash, d])),
    existingRecords: args.existingRecords ?? [],
    existingHighlightsByRecordId: args.existingHighlights,
    authorId: 'reader-me',
    batchId: args.batchId ?? 'batch-test-1',
    now: NOW,
    tickHlc,
  });
}

function storedRecord(
  overrides: Partial<StoredReadingRecord> & { id: string }
): StoredReadingRecord {
  return {
    title: 'Dune',
    author: 'Frank Herbert',
    identifiers: null,
    linked_doc_hash: null,
    cover_asset_id: null,
    cover_style: null,
    status: 'reading',
    source_progress: null,
    import_source_id: 'import-source:readwise-csv',
    created_at: NOW - 1000,
    updated_at: NOW - 1000,
    hlc: 'old-hlc',
    deleted_at: null,
    highlight_count: 0,
    placed_highlight_count: 0,
    linked_document_title: null,
    linked_document_available: false,
    ...overrides,
  };
}

function storedFromInput(h: ImportedHighlightInput): StoredImportedHighlight {
  return {
    id: h.id,
    record_id: h.record_id,
    import_source_id: h.import_source_id ?? null,
    batch_id: h.batch_id ?? null,
    external_key: h.external_key ?? null,
    dedupe_key: h.dedupe_key ?? '',
    kind: h.kind ?? 'highlight',
    quote: h.quote ?? null,
    note: h.note ?? null,
    location: h.location ?? null,
    location_start: h.location_start ?? null,
    location_end: h.location_end ?? null,
    page: h.page ?? null,
    chapter: h.chapter ?? null,
    color: h.color ?? null,
    source_created_at: h.source_created_at ?? null,
    source_updated_at: h.source_updated_at ?? null,
    provenance: h.provenance ?? null,
    alignment: h.alignment ?? null,
    materialized_annotation_ids: [...(h.materialized_annotation_ids ?? [])],
    pinned_placement: h.pinned_placement ?? false,
    user_edited_fields: [...(h.user_edited_fields ?? [])],
    source_removed_at: null,
    created_at: h.created_at ?? NOW,
    updated_at: h.updated_at ?? NOW,
    hlc: 'stored-hlc',
  };
}

function candidate(tier: BookCandidate['tier'], docHash: string): BookCandidate {
  return {
    docHash,
    title: 'Dune ' + docHash,
    confidence: tier === 'high' ? 0.95 : tier === 'medium' ? 0.65 : 0.3,
    tier,
    reasons: [],
    scores: { titleScore: 1, authorScore: 1, identifierScore: 0, quoteScore: 1 },
    quoteHitCount: 3,
    quoteSampleCount: 5,
    identifierMatch: false,
    authorMismatch: false,
  };
}

describe('mapImportColor', () => {
  it('maps source colour words onto Marge inks', () => {
    expect(mapImportColor('yellow')).toBe('amber');
    expect(mapImportColor('orange')).toBe('amber');
    expect(mapImportColor('blue')).toBe('sky');
    expect(mapImportColor('pink')).toBe('rose');
    expect(mapImportColor('green')).toBe('sage');
    expect(mapImportColor('purple')).toBe('lavender');
    expect(mapImportColor('Highlight (Blue)')).toBe('sky');
    expect(mapImportColor('chartreuse')).toBe('amber');
    expect(mapImportColor(undefined)).toBe('amber');
    expect(mapImportColor('sage')).toBe('sage');
  });
});

describe('parseReadingImportFile + summary', () => {
  it('parses My Clippings locally and counts books/highlights', () => {
    const parsed = parseReadingImportFile('My Clippings.txt', KINDLE_CLIPPINGS);
    expect(parsed.sourceKind).toBe('kindle-clippings');
    const summary = summarizeParsedImport(parsed);
    expect(summary.books).toBeGreaterThan(0);
    expect(summary.total).toBeGreaterThan(0);
  });
});

describe('linked book preparation', () => {
  it('materializes one personal annotation per placed highlight, fully linked 1:1', () => {
    const { input, summary } = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
    });

    expect(input.reading_records).toHaveLength(1);
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    // Source progress lives on the record only.
    expect(input.reading_records?.[0].source_progress?.progress).toBe(0.62);

    expect(input.imported_highlights).toHaveLength(2);
    expect(input.annotation_projections).toHaveLength(2);
    expect(summary.highlightsPlaced).toBe(2);

    const referenced = new Set(
      (input.imported_highlights ?? []).flatMap((h) => h.materialized_annotation_ids ?? [])
    );
    expect(referenced.size).toBe(input.annotation_projections?.length);

    for (const projection of input.annotation_projections ?? []) {
      expect(projection.group_id).toBe('local-circle');
      expect(projection.doc_hash).toBe('doc-dune');
      expect(projection.author_id).toBe('reader-me');
      expect(projection.type).toBe('highlight');
      expect(projection.anchor.source_cts_hash).toBe('doc-dune');
      expect(projection.anchor.block_index).toBeGreaterThanOrEqual(0);
      const block = DUNE_DOC.blocks[projection.anchor.block_index];
      expect(block.text.slice(projection.anchor.start_offset, projection.anchor.end_offset)).toBe(
        projection.anchor.exact
      );
      expect(projection).not.toHaveProperty('progress_pct');
      expect(projection).not.toHaveProperty('high_water_block');
    }

    const first = (input.annotation_projections ?? []).find((p) => p.anchor.exact.includes('must not fear'));
    expect(first?.highlight_color).toBe('amber'); // yellow -> amber
    expect(first?.body_text).toBe('My margin thought on fear');
    const second = (input.annotation_projections ?? []).find((p) => p.anchor.exact.includes('little-death'));
    expect(second?.highlight_color).toBe('sky'); // blue -> sky

    const firstHighlight = (input.imported_highlights ?? []).find((h) => h.quote?.includes('must not fear'));
    expect(firstHighlight?.materialized_annotation_ids).toEqual([first?.id]);
    expect(firstHighlight?.alignment?.status).toBe('placed');
    expect(firstHighlight?.dedupe_key).toBeTruthy();
    expect(firstHighlight?.provenance?.sourceKind).toBe('readwise-csv');
    expect(input.source?.kind).toBe('readwise-csv');
    expect(input.batch_id).toBe('batch-test-1');
  });

  it('creates one projection per segment for a multi-block highlight', () => {
    const book = duneBook({
      highlights: [
        {
          kind: 'highlight',
          quote: 'The journey continues across the quiet shore today.',
          note: 'Spans two blocks',
          color: 'rose',
        },
      ],
    });
    const { input } = prepare({
      parsed: parsedImport([book]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
    });
    expect(input.annotation_projections).toHaveLength(2);
    const [a, b] = input.annotation_projections ?? [];
    expect(a.anchor.block_index).toBe(3);
    expect(b.anchor.block_index).toBe(4);
    expect(a.body_text).toBe('Spans two blocks');
    expect(b.body_text).toBeUndefined();
    const highlight = input.imported_highlights?.[0];
    expect(highlight?.id).toBeTruthy();
    expect(highlight?.materialized_annotation_ids).toEqual([a.id, b.id]);
    expect(a.id).toBe("imported:" + highlight?.id + ":0");
    expect(b.id).toBe("imported:" + highlight?.id + ":1");
  });

  it('keeps note-only highlights unplaced with their note stored', () => {
    const book = duneBook({
      highlights: [{ kind: 'note', note: 'Only a thought, no quote' }],
    });
    const { input } = prepare({
      parsed: parsedImport([book]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
    });
    expect(input.annotation_projections).toHaveLength(0);
    expect(input.imported_highlights?.[0].note).toBe('Only a thought, no quote');
    expect(input.imported_highlights?.[0].alignment?.status).toBe('quote_only');
  });

  it('reuses an already-linked reading record instead of creating a new one', () => {
    const existing = storedRecord({
      id: 'record-already-linked',
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
    });
    const { input } = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
      existingRecords: [existing],
    });
    expect(input.reading_records).toHaveLength(1);
    expect(input.reading_records?.[0].id).toBe('record-already-linked');
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
  });
});

describe('companion preparation', () => {
  it('creates no annotations and a quote-only alignment for companion books', () => {
    const { input, summary } = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      docs: [DUNE_DOC],
    });
    expect(input.annotation_projections).toHaveLength(0);
    expect(summary.annotationsMaterialized).toBe(0);
    expect(input.reading_records?.[0].linked_doc_hash).toBeNull();
    expect(input.reading_records?.[0].id).toBe(companionRecordIdForBook(duneBook()));
    for (const h of input.imported_highlights ?? []) {
      expect(h.alignment?.status).toBe('quote_only');
      expect(h.materialized_annotation_ids).toEqual([]);
    }
    expect(input.imported_highlights?.[0].quote).toContain('must not fear');
    expect(input.imported_highlights?.[0].note).toBe('My margin thought on fear');
  });

  it('skips undecided and explicitly skipped books entirely', () => {
    const other = duneBook({ title: 'Piranesi', author: 'Susanna Clarke' });
    const { input, summary } = prepare({
      parsed: parsedImport([duneBook(), other]),
      choices: new Map<number, BookChoiceState>([
        [0, { kind: 'skip' }],
        [1, null],
      ]),
    });
    expect(input.reading_records).toHaveLength(0);
    expect(input.imported_highlights).toHaveLength(0);
    expect(input.source).toBeNull();
    expect(summary.booksSkipped).toBe(2);
    expect(summary.booksImported).toBe(0);
  });
});

describe('re-import dedupe and stable ids', () => {
  it('reuses the same record and highlight ids on a second import', () => {
    const first = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-first',
    });
    const recordInput = first.input.reading_records?.[0];
    expect(recordInput).toBeTruthy();
    const storedRec = storedRecord({
      id: recordInput?.id as string,
      title: recordInput?.title as string,
      author: recordInput?.author ?? null,
    });
    const storedHighlights = new Map<string, StoredImportedHighlight[]>([
      [storedRec.id, (first.input.imported_highlights ?? []).map(storedFromInput)],
    ]);

    const second = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      existingRecords: [storedRec],
      existingHighlights: storedHighlights,
      batchId: 'batch-second',
    });

    expect(second.input.reading_records?.[0].id).toBe(first.input.reading_records?.[0].id);
    expect(second.input.imported_highlights?.map((h) => h.id)).toEqual(
      first.input.imported_highlights?.map((h) => h.id)
    );
    expect(second.input.imported_highlights?.map((h) => h.dedupe_key)).toEqual(
      first.input.imported_highlights?.map((h) => h.dedupe_key)
    );
    const ids = (second.input.imported_highlights ?? []).map((h) => h.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The new batch id is what undo will target; the re-import is a new batch.
    expect(second.input.batch_id).toBe('batch-second');
    expect(second.input.imported_highlights?.[0].batch_id).toBe('batch-second');
  });

  it('collapses duplicate incoming highlights within one import', () => {
    const dupe = duneBook().highlights[0];
    const book = duneBook({ highlights: [dupe, { ...dupe }] });
    const { input } = prepare({
      parsed: parsedImport([book]),
      choices: new Map([[0, { kind: 'companion' }]]),
    });
    expect(input.imported_highlights).toHaveLength(1);
  });

  it('keeps the caller batch id stable across a retry-style re-prepare', () => {
    const a = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-stable',
    });
    const b = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-stable',
    });
    expect(a.input.batch_id).toBe('batch-stable');
    expect(b.input.batch_id).toBe('batch-stable');
    expect(newImportBatchId(NOW)).not.toBe(newImportBatchId(NOW));
  });
});

describe('initialChoiceForBook (no auto-link on medium)', () => {
  const book = duneBook();
  it('leaves a medium candidate undecided', () => {
    expect(
      initialChoiceForBook({ book, candidates: [candidate('medium', 'doc-x')], existingRecords: [] })
    ).toBeNull();
  });
  it('leaves a low candidate undecided', () => {
    expect(
      initialChoiceForBook({ book, candidates: [candidate('low', 'doc-x')], existingRecords: [] })
    ).toBeNull();
  });
  it('preselects a single high candidate', () => {
    expect(
      initialChoiceForBook({
        book,
        candidates: [candidate('high', 'doc-x'), candidate('medium', 'doc-y')],
        existingRecords: [],
      })
    ).toEqual({ kind: 'document', docHash: 'doc-x' });
  });
  it('does not preselect when two candidates are high', () => {
    expect(
      initialChoiceForBook({
        book,
        candidates: [candidate('high', 'doc-x'), candidate('high', 'doc-y')],
        existingRecords: [],
      })
    ).toBeNull();
  });
  it('preselects the document of an already-linked record', () => {
    const existing = storedRecord({ id: 'r1', linked_doc_hash: 'doc-x', linked_document_available: true });
    expect(
      initialChoiceForBook({
        book,
        candidates: [candidate('medium', 'doc-x'), candidate('high', 'doc-y')],
        existingRecords: [existing],
      })
    ).toEqual({ kind: 'document', docHash: 'doc-x' });
  });
  it('preselects companion when a companion record already exists', () => {
    const existing = storedRecord({ id: companionRecordIdForBook(book) });
    expect(
      initialChoiceForBook({ book, candidates: [candidate('high', 'doc-x')], existingRecords: [existing] })
    ).toEqual({ kind: 'companion' });
  });
});
describe('prepareLinkAlignment (linking a companion places quotes)', () => {
  function storedCompanionHighlights() {
    const first = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-companion',
    });
    const recordId = first.input.reading_records?.[0].id as string;
    return {
      recordId,
      stored: (first.input.imported_highlights ?? []) as ImportedHighlightInput[],
    };
  }

  function linkedRecord(recordId: string): StoredReadingRecord {
    return storedRecord({
      id: recordId,
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
    });
  }

  it('places stored quotes in one batch without unlinking the record', () => {
    const { recordId, stored } = storedCompanionHighlights();
    const storedHighlights = stored.map(storedFromInput);
    const { input, summary } = prepareLinkAlignment({
      record: linkedRecord(recordId),
      canonicalDoc: DUNE_DOC,
      highlights: storedHighlights,
      authorId: 'reader-me',
      batchId: 'batch-link-1',
      now: NOW,
      tickHlc,
    });
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    expect(summary.placed).toBe(2);
    expect(summary.newlyPlaced).toBe(2);
    expect(summary.projections).toBe(2);
    expect(input.annotation_projections).toHaveLength(2);
    for (const p of input.annotation_projections ?? []) {
      expect(p.group_id).toBe('local-circle');
      expect(p.doc_hash).toBe('doc-dune');
      expect(p.anchor.source_cts_hash).toBe('doc-dune');
    }
    const referenced = new Set(
      (input.imported_highlights ?? []).flatMap((h) => h.materialized_annotation_ids ?? [])
    );
    expect(referenced.size).toBe(2);
    const firstProj = (input.annotation_projections ?? []).find((p) =>
      p.anchor.exact.includes('must not fear')
    );
    expect(firstProj?.body_text).toBe('My margin thought on fear');
    expect(firstProj?.highlight_color).toBe('amber');
  });

  it('creates no duplicate projections for already-materialized segments', () => {
    const { recordId, stored } = storedCompanionHighlights();
    const firstRun = prepareLinkAlignment({
      record: linkedRecord(recordId),
      canonicalDoc: DUNE_DOC,
      highlights: stored.map(storedFromInput),
      authorId: 'reader-me',
      batchId: 'batch-link-1',
      now: NOW,
      tickHlc,
    });
    const placedStored = (firstRun.input.imported_highlights ?? []).map(storedFromInput);
    const secondRun = prepareLinkAlignment({
      record: linkedRecord(recordId),
      canonicalDoc: DUNE_DOC,
      highlights: placedStored,
      authorId: 'reader-me',
      batchId: 'batch-link-2',
      now: NOW + 1000,
      tickHlc,
    });
    expect(secondRun.summary.placed).toBe(2);
    expect(secondRun.summary.newlyPlaced).toBe(0);
    expect(secondRun.summary.projections).toBe(0);
    expect(secondRun.input.annotation_projections).toHaveLength(0);
    expect(secondRun.input.imported_highlights).toHaveLength(0);
  });

  it('preserves pinned placements and user-edited fields', () => {
    const { recordId, stored } = storedCompanionHighlights();
    const highlights = stored.map(storedFromInput);
    const pinned = {
      ...highlights[0],
      pinned_placement: true,
      alignment: {
        status: 'needs_review' as const,
        method: 'exact' as const,
        confidence: 0.5,
        segments: [],
      },
    };
    const edited = {
      ...highlights[1],
      quote: 'Fear is the little-death',
      user_edited_fields: ['quote'],
    };
    const { input, summary } = prepareLinkAlignment({
      record: linkedRecord(recordId),
      canonicalDoc: DUNE_DOC,
      highlights: [pinned, edited],
      authorId: 'reader-me',
      batchId: 'batch-link-3',
      now: NOW,
      tickHlc,
    });
    expect(summary.needsReview).toBe(1); // pinned stays needs_review, untouched
    expect(input.imported_highlights?.map((h) => h.id)).not.toContain(pinned.id);
    const editedInput = (input.imported_highlights ?? []).find((h) => h.id === edited.id);
    expect(editedInput?.quote).toBe('Fear is the little-death');
    expect(editedInput?.user_edited_fields).toEqual(['quote']);
    expect(editedInput?.alignment?.status).toBe('placed');
  });
});

describe('unrepresented imported highlights + synthetic notebook entries', () => {
  it('filters out materialized highlights and builds read-only synthetics', () => {
    const placed = storedFromInput({
      id: 'h-placed',
      record_id: 'r1',
      dedupe_key: 'k1',
      kind: 'highlight',
      quote: 'Placed quote',
      materialized_annotation_ids: ['ann-1'],
    });
    const noteOnly = storedFromInput({
      id: 'h-note',
      record_id: 'r1',
      dedupe_key: 'k2',
      kind: 'note',
      quote: null,
      note: 'Only a thought',
      materialized_annotation_ids: [],
    });
    const quoteOnly = storedFromInput({
      id: 'h-quote',
      record_id: 'r1',
      dedupe_key: 'k3',
      kind: 'highlight',
      quote: 'Unplaced quote',
      materialized_annotation_ids: [],
    });
    const unrepresented = unrepresentedImportedHighlights(
      [placed, noteOnly, quoteOnly],
      new Set(['ann-1'])
    );
    expect(unrepresented.map((h) => h.id)).toEqual(['h-note', 'h-quote']);

    const noteSynthetic = importedHighlightToSyntheticAnnotation(noteOnly, 'doc-dune', 'reader-me');
    expect(isImportedSyntheticId(noteSynthetic.id)).toBe(true);
    expect(noteSynthetic.type).toBe('comment');
    expect(noteSynthetic.body_text).toBe('Only a thought');
    expect(noteSynthetic.local_block_index).toBe(-1);

    const quoteSynthetic = importedHighlightToSyntheticAnnotation(quoteOnly, 'doc-dune', 'reader-me');
    expect(quoteSynthetic.type).toBe('highlight');
    expect(quoteSynthetic.anchor.exact).toBe('Unplaced quote');
  });
});

describe('linked record canonical document safety (HIGH #4)', () => {
  it('refuses to downgrade an already-linked record when its canonical document is unavailable', () => {
    const existing = storedRecord({
      id: 'record-linked',
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
    });
    expect(() =>
      prepare({
        parsed: parsedImport([duneBook()]),
        choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
        docs: [],
        existingRecords: [existing],
      })
    ).toThrow(/Canonical document doc-dune.*linked reading record record-linked.*unavailable.*downgrade/i);
  });

  it('also refuses an explicit companion choice that would downgrade an existing linked record', () => {
    const existing = storedRecord({
      id: 'record-linked',
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
    });
    expect(() =>
      prepare({
        parsed: parsedImport([duneBook()]),
        choices: new Map([[0, { kind: 'companion' }]]),
        docs: [],
        existingRecords: [existing],
      })
    ).toThrow(/unavailable.*downgrade/i);
  });
});

describe('unavailable linked document companion re-import (deleted document)', () => {
  it('preserves placed highlights and keeps the linked hash when the linked document was deleted', () => {
    const first = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
      batchId: 'batch-linked-first',
    });
    const recordId = first.input.reading_records?.[0].id as string;
    const storedHighlights = (first.input.imported_highlights ?? []).map(storedFromInput);
    expect(storedHighlights.length).toBeGreaterThan(0);
    expect(storedHighlights.every((h) => h.alignment?.status === 'placed')).toBe(true);

    const existing = storedRecord({
      id: recordId,
      linked_doc_hash: 'doc-dune',
      linked_document_available: false,
    });
    const book = duneBook({
      highlights: [
        ...duneBook().highlights,
        {
          kind: 'highlight',
          quote: 'A newly imported passage that was never placed',
          note: 'new note',
          color: 'blue',
          location: 'Location 120',
          locationStart: 120,
          locationEnd: 121,
          createdAt: '2024-03-05T09:00:00.000Z',
        },
      ],
    });

    const { input, summary } = prepare({
      parsed: parsedImport([book]),
      choices: new Map([[0, { kind: 'companion' }]]),
      docs: [],
      existingRecords: [existing],
      existingHighlights: new Map([[recordId, storedHighlights]]),
      batchId: 'batch-unavailable-reimport',
    });

    expect(input.reading_records).toHaveLength(1);
    expect(input.reading_records?.[0].id).toBe(recordId);
    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    expect(input.annotation_projections).toHaveLength(0);
    expect(summary.annotationsMaterialized).toBe(0);

    for (const stored of storedHighlights) {
      const preserved = (input.imported_highlights ?? []).find((h) => h.id === stored.id);
      expect(preserved).toBeTruthy();
      expect(preserved?.alignment).toEqual(stored.alignment);
      expect(preserved?.materialized_annotation_ids).toEqual(
        stored.materialized_annotation_ids
      );
      expect(preserved?.materialized_annotation_ids?.length).toBeGreaterThan(0);
    }

    const fresh = (input.imported_highlights ?? []).find((h) =>
      h.quote?.includes('newly imported passage')
    );
    expect(fresh?.alignment?.status).toBe('quote_only');
    expect(fresh?.alignment?.reasons).toContain('document_unavailable');
    expect(fresh?.materialized_annotation_ids).toEqual([]);

    expect(summary.highlightsPlaced).toBe(storedHighlights.length);
    expect(summary.highlightsQuoteOnly).toBe(1);
    expect(input.summary?.highlights_placed).toBe(storedHighlights.length);
    expect(input.summary?.highlights_quote_only).toBe(1);
  });

  it('keeps an existing quote-only highlight quote-only on unavailable re-import', () => {
    const first = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-companion-first',
    });
    const recordId = first.input.reading_records?.[0].id as string;
    const storedHighlights = (first.input.imported_highlights ?? []).map(storedFromInput);
    expect(storedHighlights.every((h) => h.alignment?.status === 'quote_only')).toBe(true);

    const existing = storedRecord({
      id: recordId,
      linked_doc_hash: 'doc-dune',
      linked_document_available: false,
    });
    const { input, summary } = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      docs: [],
      existingRecords: [existing],
      existingHighlights: new Map([[recordId, storedHighlights]]),
      batchId: 'batch-unavailable-quote-only',
    });

    expect(input.annotation_projections).toHaveLength(0);
    for (const stored of storedHighlights) {
      const preserved = (input.imported_highlights ?? []).find((h) => h.id === stored.id);
      expect(preserved?.alignment?.status).toBe('quote_only');
      expect(preserved?.alignment).toEqual(stored.alignment);
      expect(preserved?.materialized_annotation_ids).toEqual([]);
    }
    expect(summary.highlightsPlaced).toBe(0);
    expect(summary.highlightsQuoteOnly).toBe(storedHighlights.length);
    expect(input.summary?.highlights_placed).toBe(0);
  });

  it('updates the source note on a preserved placed highlight while keeping its placement', () => {
    const placedBook = duneBook({
      highlights: [
        {
          kind: 'highlight',
          quote: 'I must not fear. Fear is the mind-killer.',
          note: 'original note',
          color: 'yellow',
          location: 'Location 88-90',
          locationStart: 88,
          locationEnd: 90,
          chapter: 'Chapter One',
          createdAt: '2024-03-04T09:00:00.000Z',
          externalKey: 'hl-fear-1',
        },
      ],
    });
    const first = prepare({
      parsed: parsedImport([placedBook]),
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
      batchId: 'batch-placed-first',
    });
    const recordId = first.input.reading_records?.[0].id as string;
    const storedHighlights = (first.input.imported_highlights ?? []).map(storedFromInput);
    const stored = storedHighlights[0];
    expect(stored.alignment?.status).toBe('placed');
    expect(stored.materialized_annotation_ids.length).toBeGreaterThan(0);

    const existing = storedRecord({
      id: recordId,
      linked_doc_hash: 'doc-dune',
      linked_document_available: false,
    });
    const updatedBook = duneBook({
      highlights: [
        {
          ...placedBook.highlights[0],
          note: 'updated source note',
          color: 'blue',
        },
      ],
    });
    const { input, summary } = prepare({
      parsed: parsedImport([updatedBook]),
      choices: new Map([[0, { kind: 'companion' }]]),
      docs: [],
      existingRecords: [existing],
      existingHighlights: new Map([[recordId, storedHighlights]]),
      batchId: 'batch-unavailable-note-update',
    });

    expect(input.annotation_projections).toHaveLength(0);
    const preserved = (input.imported_highlights ?? []).find((h) => h.id === stored.id);
    expect(preserved).toBeTruthy();
    expect(preserved?.note).toBe('updated source note');
    expect(preserved?.color).toBe('blue');
    expect(preserved?.alignment).toEqual(stored.alignment);
    expect(preserved?.alignment?.status).toBe('placed');
    expect(preserved?.materialized_annotation_ids).toEqual(
      stored.materialized_annotation_ids
    );
    expect(summary.highlightsPlaced).toBe(1);
    expect(summary.highlightsQuoteOnly).toBe(0);
    expect(input.summary?.highlights_placed).toBe(1);
  });

  it('does not throw when no stored highlights are supplied for an unavailable linked record', () => {
    const existing = storedRecord({
      id: 'record-linked',
      linked_doc_hash: 'doc-dune',
      linked_document_available: false,
    });
    const { input, summary } = prepare({
      parsed: parsedImport([duneBook()]),
      choices: new Map([[0, { kind: 'companion' }]]),
      docs: [],
      existingRecords: [existing],
    });

    expect(input.reading_records?.[0].linked_doc_hash).toBe('doc-dune');
    expect(input.annotation_projections).toHaveLength(0);
    for (const h of input.imported_highlights ?? []) {
      expect(h.alignment?.status).toBe('quote_only');
      expect(h.alignment?.reasons).toContain('document_unavailable');
      expect(h.materialized_annotation_ids).toEqual([]);
    }
    expect(summary.highlightsPlaced).toBe(0);
    expect(summary.highlightsQuoteOnly).toBe(2);
  });
});

describe('record-namespaced deterministic highlight ids (MEDIUM #6)', () => {
  const sharedHighlight = {
    kind: 'highlight' as const,
    quote: 'I must not fear. Fear is the mind-killer.',
    location: 'Location 10',
    locationStart: 10,
    locationEnd: 10,
    color: 'yellow',
    createdAt: '2024-03-04T09:00:00.000Z',
  };
  const bookA: ParsedBook = {
    title: 'Dune',
    author: 'Frank Herbert',
    highlights: [{ ...sharedHighlight }],
  };
  const bookB: ParsedBook = {
    title: 'Dune Messiah',
    author: 'Frank Herbert',
    highlights: [{ ...sharedHighlight }],
  };
  const docA = canonDoc('doc-a', 'Dune', 'Frank Herbert', [
    'I must not fear. Fear is the mind-killer.',
  ]);
  const docB = canonDoc('doc-b', 'Dune Messiah', 'Frank Herbert', [
    'I must not fear. Fear is the mind-killer.',
  ]);

  it('gives identical quotes in two books distinct ids and annotation projections in one batch, and is idempotent on re-import', () => {
    const first = prepare({
      parsed: parsedImport([bookA, bookB]),
      choices: new Map<number, BookChoiceState>([
        [0, { kind: 'document', docHash: 'doc-a' }],
        [1, { kind: 'document', docHash: 'doc-b' }],
      ]),
      docs: [docA, docB],
      batchId: 'batch-two-books',
    });
    expect(first.input.imported_highlights).toHaveLength(2);
    const [hlA, hlB] = first.input.imported_highlights ?? [];
    expect(hlA.record_id).not.toBe(hlB.record_id);
    expect(hlA.id).not.toBe(hlB.id);
    expect(hlA.id).toContain(hlA.record_id);
    expect(hlB.id).toContain(hlB.record_id);
    expect(hlA.dedupe_key).toBe(hlB.dedupe_key);
    expect(first.input.annotation_projections).toHaveLength(2);
    const [annA, annB] = first.input.annotation_projections ?? [];
    expect(annA.id).not.toBe(annB.id);
    expect(annA.id).toBe('imported:' + hlA.id + ':0');
    expect(annB.id).toBe('imported:' + hlB.id + ':0');

    const existingRecords = (first.input.reading_records ?? []).map((r) =>
      storedRecord({
        id: r.id,
        title: r.title ?? '',
        author: r.author ?? null,
        linked_doc_hash: r.linked_doc_hash ?? null,
        linked_document_available: true,
      })
    );
    const existingHighlights = new Map(
      existingRecords.map((r) => [
        r.id,
        (first.input.imported_highlights ?? [])
          .filter((h) => h.record_id === r.id)
          .map(storedFromInput),
      ])
    );
    const second = prepare({
      parsed: parsedImport([bookA, bookB]),
      choices: new Map<number, BookChoiceState>([
        [0, { kind: 'document', docHash: 'doc-a' }],
        [1, { kind: 'document', docHash: 'doc-b' }],
      ]),
      docs: [docA, docB],
      existingRecords,
      existingHighlights,
      batchId: 'batch-two-books-again',
    });
    expect(second.input.imported_highlights?.map((h) => h.id)).toEqual(
      first.input.imported_highlights?.map((h) => h.id)
    );
    expect(second.input.annotation_projections?.map((p) => p.id)).toEqual(
      first.input.annotation_projections?.map((p) => p.id)
    );
  });

  it('keeps identical quotes across books in separate batches distinct while re-importing each idempotently', () => {
    const firstA = prepare({
      parsed: parsedImport([bookA]),
      choices: new Map([[0, { kind: 'companion' }]]),
      batchId: 'batch-a1',
    });
    const recA = firstA.input.reading_records?.[0];
    const recordA = storedRecord({
      id: recA?.id as string,
      title: recA?.title ?? 'Dune',
      author: recA?.author ?? null,
    });
    const highlightsA = (firstA.input.imported_highlights ?? []).map(storedFromInput);

    const firstB = prepare({
      parsed: parsedImport([bookB]),
      choices: new Map([[0, { kind: 'companion' }]]),
      existingRecords: [recordA],
      existingHighlights: new Map([[recordA.id, highlightsA]]),
      batchId: 'batch-b1',
    });
    const hlA = firstA.input.imported_highlights?.[0];
    const hlB = firstB.input.imported_highlights?.[0];
    expect(hlA?.id).toBeTruthy();
    expect(hlB?.id).toBeTruthy();
    expect(hlA?.id).not.toBe(hlB?.id);
    expect(hlA?.record_id).not.toBe(hlB?.record_id);
    expect(hlA?.dedupe_key).toBe(hlB?.dedupe_key);

    const recB = firstB.input.reading_records?.[0];
    const recordB = storedRecord({
      id: recB?.id as string,
      title: recB?.title ?? 'Dune Messiah',
      author: recB?.author ?? null,
    });
    const secondB = prepare({
      parsed: parsedImport([bookB]),
      choices: new Map([[0, { kind: 'companion' }]]),
      existingRecords: [recordA, recordB],
      existingHighlights: new Map([
        [recordA.id, highlightsA],
        [recordB.id, (firstB.input.imported_highlights ?? []).map(storedFromInput)],
      ]),
      batchId: 'batch-b2',
    });
    expect(secondB.input.imported_highlights?.[0].id).toBe(hlB?.id);
  });
});

describe('cross-source re-import handling (LOW)', () => {
  it('does not duplicate a passage already imported from another source', () => {
    const kindleParsed: ParsedImport = {
      ...parsedImport([duneBook()]),
      sourceKind: 'kindle-clippings',
      capabilities: ADAPTER_CAPABILITIES['kindle-clippings'],
    };
    const first = prepare({
      parsed: kindleParsed,
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
      batchId: 'batch-kindle',
    });
    expect(first.input.imported_highlights).toHaveLength(2);
    expect(first.input.annotation_projections).toHaveLength(2);
    const rec = first.input.reading_records?.[0];
    const record = storedRecord({
      id: rec?.id as string,
      title: rec?.title ?? 'Dune',
      author: rec?.author ?? null,
      linked_doc_hash: 'doc-dune',
      linked_document_available: true,
    });
    const highlights = new Map([
      [record.id, (first.input.imported_highlights ?? []).map(storedFromInput)],
    ]);

    const second = prepare({
      parsed: parsedImport([duneBook()]), // Readwise CSV, same book/passages
      choices: new Map([[0, { kind: 'document', docHash: 'doc-dune' }]]),
      docs: [DUNE_DOC],
      existingRecords: [record],
      existingHighlights: highlights,
      batchId: 'batch-readwise',
    });
    expect(second.input.imported_highlights).toHaveLength(0);
    expect(second.input.annotation_projections).toHaveLength(0);
    expect(second.summary.importedHighlights).toBe(0);
    expect(second.summary.crossSourceDuplicatesProposed).toBe(2);
    expect(second.input.reading_records?.[0].id).toBe(record.id);
    expect(second.input.summary?.cross_source_duplicates_proposed).toBe(2);
  });
});