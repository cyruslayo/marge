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