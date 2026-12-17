import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import { normalizeText } from '../textNormalize';
import type { CanonicalBlock, CanonicalDocument } from '../types';
import {
  alignBookHighlights,
  alignQuoteToDocument,
  applySourceRemoval,
  cleanImportedText,
  collapseSameSourceDuplicates,
  highlightFingerprint,
  mergeImportedHighlights,
  parseImportedDate,
  parseImportFile,
  parseKindleClippings,
  parseKindleNotebookHtml,
  parseReadwiseCsv,
  prepareDocumentForAlignment,
  rankBookCandidates,
  textFingerprint,
} from './index';
import type { ParsedBook, ParsedHighlight, SourceKind } from './index';
import {
  KINDLE_CLIPPINGS,
  KINDLE_HTML_CONTAINER,
  KINDLE_HTML_HEADINGS,
  READWISE_CSV_BOM,
  READWISE_CSV_NO_UPDATED_AT,
  READWISE_CSV_SNAKE,
  READWISE_CSV_STANDARD,
} from './fixtures';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDoc(opts: {
  title?: string;
  author?: string;
  texts: string[];
  hash?: string;
  chapterTitles?: Array<string | undefined>;
  chapterIndexes?: number[];
}): CanonicalDocument {
  const blocks: CanonicalBlock[] = opts.texts.map((text, i) => {
    const chapterIndex = opts.chapterIndexes?.[i] ?? 0;
    const block: CanonicalBlock = {
      block_index: i,
      text,
      normalized_text: normalizeText(text),
      chapter_index: chapterIndex,
    };
    const ct = opts.chapterTitles?.[i];
    if (ct) block.chapter_title = ct;
    return block;
  });
  const doc: CanonicalDocument = {
    cts_hash: opts.hash ?? `hash-${opts.title ?? 'book'}-${opts.texts.length}`,
    shingle_signature: [],
    title: opts.title ?? 'A Book',
    total_blocks: blocks.length,
    blocks,
  };
  if (opts.author) doc.author = opts.author;
  return doc;
}

function hexCells(values: string[]): string {
  return values
    .map((v) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v))
    .join(',');
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function expectValidImport(imp: { books: ParsedBook[] }): void {
  expect(Array.isArray(imp.books)).toBe(true);
  for (const book of imp.books) {
    expect(typeof book.title).toBe('string');
    expect(Array.isArray(book.highlights)).toBe(true);
    for (const h of book.highlights) {
      expect(['highlight', 'note', 'bookmark']).toContain(h.kind);
      if (h.quote !== undefined) expect(typeof h.quote).toBe('string');
      if (h.note !== undefined) expect(typeof h.note).toBe('string');
      if (h.kind !== 'bookmark') {
        expect(Boolean((h.quote && h.quote.trim()) || (h.note && h.note.trim()))).toBe(true);
      }
      if (h.locationStart !== undefined) expect(Number.isFinite(h.locationStart)).toBe(true);
      if (h.locationEnd !== undefined) expect(Number.isFinite(h.locationEnd)).toBe(true);
    }
  }
}

const wordArb = fc.stringOf(fc.constantFrom(...'abcdefghijklmnoprstuvwxz'.split('')), {
  minLength: 3,
  maxLength: 8,
});
const sentenceArb = fc.array(wordArb, { minLength: 3, maxLength: 9 }).map((w) => w.join(' '));

// ---------------------------------------------------------------------------
// Example-based fixture tests
// ---------------------------------------------------------------------------

describe('readingImport parsers: fixtures', () => {
  it('parses Kindle Notebook HTML note containers and drops script content', () => {
    const imp = parseKindleNotebookHtml(KINDLE_HTML_CONTAINER);
    expect(imp.sourceKind).toBe('kindle-notebook-html');
    expect(imp.books).toHaveLength(1);
    const book = imp.books[0];
    expect(book.title).toBe('The Left Hand of Darkness');
    expect(book.author).toBe('Ursula K. Le Guin');
    expect(book.highlights).toHaveLength(3);

    const [hl, note, bookmark] = book.highlights;
    expect(hl).toMatchObject({
      kind: 'highlight',
      quote: 'It is the journey that matters, not the arrival.',
      locationStart: 140,
      locationEnd: 143,
      page: '12',
      chapter: 'Chapter 1',
    });
    expect(hl.createdAt).toBe(parseImportedDate('Tuesday, January 2, 2024 10:11:12 AM'));
    expect(note).toMatchObject({ kind: 'note', note: 'Remember this image for the essay.' });
    expect(bookmark.kind).toBe('bookmark');
    expect(JSON.stringify(imp)).not.toContain('must never appear');
    expectValidImport(imp);
  });

  it('parses Kindle Notebook HTML with heading anchors and no note classes', () => {
    const imp = parseKindleNotebookHtml(KINDLE_HTML_HEADINGS);
    expect(imp.books).toHaveLength(1);
    const book = imp.books[0];
    expect(book.title).toBe('Dune');
    expect(book.author).toBe('Frank Herbert');
    expect(book.highlights).toHaveLength(3);
    expect(book.highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'I must not fear. Fear is the mind-killer.',
      locationStart: 88,
      chapter: 'Chapter One',
    });
    expect(book.highlights[1].quote).toContain('little-death');
    expect(book.highlights[2].kind).toBe('bookmark');
    expectValidImport(imp);
  });

  it('parses My Clippings: multiline highlight, multiparagraph note with delimiter-like line, bookmark, second book', () => {
    const imp = parseKindleClippings(KINDLE_CLIPPINGS);
    expect(imp.sourceKind).toBe('kindle-clippings');
    expect(imp.books).toHaveLength(2);
    const [leftHand, dune] = imp.books;
    expect(leftHand.title).toBe('The Left Hand of Darkness');
    expect(leftHand.author).toBe('Ursula K. Le Guin');
    expect(leftHand.highlights).toHaveLength(3);
    expect(leftHand.highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'It is the journey that matters,\nnot the arrival.',
      locationStart: 140,
      locationEnd: 143,
      page: '12',
    });
    expect(leftHand.highlights[1].kind).toBe('note');
    expect(leftHand.highlights[1].note).toContain('second paragraph');
    expect(leftHand.highlights[1].note).toContain('==========');
    expect(leftHand.highlights[1].note).toContain('still the same note, not a new entry.');
    expect(leftHand.highlights[2].kind).toBe('bookmark');
    expect(dune.title).toBe('Dune');
    expect(dune.highlights).toHaveLength(1);
    expectValidImport(imp);
  });

  it('parses Readwise CSV with BOM, quoted commas/quotes/newlines, and grouping', () => {
    const imp = parseReadwiseCsv(READWISE_CSV_BOM);
    expect(imp.sourceKind).toBe('readwise-csv');
    expect(imp.books).toHaveLength(2);
    const leftHand = imp.books.find((b) => b.title.includes('Left Hand'));
    expect(leftHand?.highlights[0].quote).toBe('It is the journey, she said, that "matters" most.');
    expect(leftHand?.highlights[0]).toMatchObject({
      kind: 'highlight',
      locationStart: 140,
      locationEnd: 143,
      chapter: 'Chapter 1',
      color: 'yellow',
      externalKey: '101',
    });
    const dune = imp.books.find((b) => b.title === 'Dune');
    expect(dune?.highlights).toHaveLength(2);
    expect(dune?.highlights[0].note).toBe('First line of note\nsecond line of note');
    expect(dune?.highlights[1]).toMatchObject({ kind: 'note', note: 'Only a note here' });
    expectValidImport(imp);
  });

  it('parses Readwise CSV with snake_case flexible headers', () => {
    const imp = parseReadwiseCsv(READWISE_CSV_SNAKE);
    expect(imp.books).toHaveLength(1);
    expect(imp.books[0].title).toBe('Piranesi');
    expect(imp.books[0].author).toBe('Susanna Clarke');
    expect(imp.books[0].highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'The Beauty of the House is immeasurable',
      externalKey: '201',
      color: 'rose',
    });
    expectValidImport(imp);
  });

  it('preserves Unicode, RTL, and emoji text, and survives clipping-limit length entries', () => {
    const quote = 'مرحبا بالعالم 👋 می‌خواهم أن أقرأ 📚';
    const clippings = `Unicode Book (Some Author)\n- Your Highlight on Location 1-2 | Added on Tuesday, January 2, 2024 10:11:12 AM\n\n${quote}\n==========`;
    const imp = parseKindleClippings(clippings);
    expect(imp.books[0].highlights[0].quote).toBe(quote);

    const csv = parseReadwiseCsv(['Title,Author,Highlight,Note', hexCells(['Unicode Book', 'Some Author', quote, 'ملاحظة 📚'])].join('\n'));
    expect(csv.books[0].highlights[0].quote).toBe(quote);
    expect(csv.books[0].highlights[0].note).toBe('ملاحظة 📚');

    const doc = makeDoc({ texts: [`Reader said: ${quote} softly.`] });
    const alignment = alignQuoteToDocument(quote, doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.segments[0].normalizedText).toBe(normalizeText(quote));

    const longQuote = `${'word '.repeat(1000).trim()}...`;
    const longImp = parseKindleClippings(
      `Long Book (Author)\n- Your Highlight on Location 1-2 | Added on Tuesday, January 2, 2024 10:11:12 AM\n\n${longQuote}\n==========`
    );
    expect(longImp.books[0].highlights[0].quote).toBe(longQuote);
  });

  it('dispatches by extension and by sniffing, and returns unknown for unrecognized content', () => {
    expect(parseImportFile('notes.html', KINDLE_HTML_HEADINGS).sourceKind).toBe('kindle-notebook-html');
    expect(parseImportFile('My Clippings.txt', KINDLE_CLIPPINGS).sourceKind).toBe('kindle-clippings');
    expect(parseImportFile('export.csv', READWISE_CSV_SNAKE).sourceKind).toBe('readwise-csv');
    expect(parseImportFile('download', KINDLE_CLIPPINGS).sourceKind).toBe('kindle-clippings');
    expect(parseImportFile('download', READWISE_CSV_SNAKE).sourceKind).toBe('readwise-csv');
    expect(parseImportFile('download', '<html><body><p>hi</p></body></html>').sourceKind).toBe(
      'kindle-notebook-html'
    );
    const unknown = parseImportFile('mystery.bin', 'just some prose without structure');
    expect(unknown.sourceKind).toBe('unknown');
    expect(unknown.books).toEqual([]);
    // Bytes input is accepted (UTF-8).
    const bytes = new TextEncoder().encode(KINDLE_CLIPPINGS);
    expect(parseImportFile('My Clippings.txt', bytes).books).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Alignment: examples
// ---------------------------------------------------------------------------

describe('readingImport alignment: examples', () => {
  const doc = makeDoc({
    title: 'Alignment Book',
    texts: [
      'Alpha bravo charlie delta echo foxtrot.',
      'Golf hotel india juliet kilo lima.',
      'Mike november oscar papa quebec romeo.',
    ],
  });

  it('places a unique exact quote and verifies its stored range', () => {
    const alignment = alignQuoteToDocument('charlie delta echo', doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('exact');
    expect(alignment.confidence).toBe(1);
    expect(alignment.segments).toHaveLength(1);
    const seg = alignment.segments[0];
    expect(seg.block_index).toBe(0);
    expect(normalizeText(doc.blocks[0].text.slice(seg.start_offset, seg.end_offset))).toBe(
      seg.normalizedText
    );
    expect(seg.normalizedText).toBe(normalizeText('charlie delta echo'));
  });

  it('splits a multi-block quote into segments that reconstruct it', () => {
    const quote = 'charlie delta echo foxtrot. Golf hotel india juliet kilo';
    const alignment = alignQuoteToDocument(quote, doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('exact');
    expect(alignment.segments).toHaveLength(2);
    const joined = alignment.segments.map((s) => s.normalizedText).join(' ');
    expect(joined).toBe(normalizeText(quote));
    for (const seg of alignment.segments) {
      const block = doc.blocks[seg.block_index];
      expect(normalizeText(block.text.slice(seg.start_offset, seg.end_offset))).toBe(seg.normalizedText);
    }
  });

  it('never auto-places a repeated quote without context, and context can disambiguate', () => {
    const repeated = makeDoc({
      texts: [
        'The door opened slowly.',
        'Something entirely different happened here.',
        'The door opened slowly.',
      ],
      chapterTitles: ['Chapter One', 'Chapter One', 'Chapter Two'],
      chapterIndexes: [0, 0, 1],
    });
    const ambiguous = alignQuoteToDocument('The door opened slowly.', repeated);
    expect(ambiguous.status).toBe('needs_review');
    expect(ambiguous.segments).toEqual([]);
    expect(ambiguous.alternatives.length).toBeGreaterThanOrEqual(2);
    expect(ambiguous.occurrenceCount).toBe(2);

    const byChapter = alignQuoteToDocument('The door opened slowly.', repeated, {
      chapter: 'Chapter Two',
    });
    expect(byChapter.status).toBe('placed');
    expect(byChapter.segments[0].block_index).toBe(2);
    expect(byChapter.reasons).toContain('exact_disambiguated_by_chapter');

    const byOrdinal = alignQuoteToDocument('The door opened slowly.', repeated, { ordinal: 1 });
    expect(byOrdinal.status).toBe('placed');
    expect(byOrdinal.segments[0].block_index).toBe(0);

    // A bare numeric location alone must never cause placement.
    const byLocationOnly = alignQuoteToDocument('The door opened slowly.', repeated, {
      locationStart: 999,
      location: 'Location 999',
    });
    expect(byLocationOnly.status).toBe('needs_review');
  });

  it('places a near-exact fuzzy quote and leaves distant quotes quote-only', () => {
    const longDoc = makeDoc({
      texts: [
        'The committee decided that the harbour lights would remain lit throughout the long winter season.',
        'An unrelated paragraph about cooking rice and lentils for supper.',
      ],
    });
    const typo = alignQuoteToDocument(
      'The committee decided that the harbour lights would remain lit throughout the long summer season.',
      longDoc
    );
    // One word differs in a long sentence: similarity is high and the
    // winner is unambiguous, so it places as fuzzy.
    expect(typo.status).toBe('placed');
    expect(typo.method).toBe('fuzzy');
    expect(typo.segments).toHaveLength(1);
    expect(typo.segments[0].block_index).toBe(0);
    expect(typo.confidence).toBeGreaterThanOrEqual(0.85);
    const absent = alignQuoteToDocument('Quantum chromodynamics describes quarks and gluons.', longDoc);
    expect(absent.status).toBe('quote_only');
    expect(absent.segments).toEqual([]);
  });

  it('aligns a parsed book with summary counts', () => {
    const book: ParsedBook = {
      title: 'Alignment Book',
      highlights: [
        { kind: 'highlight', quote: 'hotel india juliet' },
        { kind: 'highlight', quote: 'papa quebec romeo' },
        { kind: 'bookmark' },
        { kind: 'highlight', quote: 'words that appear nowhere in this little book at all' },
      ],
    };
    const result = alignBookHighlights(book, doc);
    expect(result.total).toBe(4);
    expect(result.placed).toBe(2);
    expect(result.quoteOnly).toBe(2);
    expect(result.needsReview).toBe(0);
    expect(result.entries[0].alignment.status).toBe('placed');
  });
});

// ---------------------------------------------------------------------------
// Merge: examples
// ---------------------------------------------------------------------------

describe('readingImport merge: examples', () => {
  it('collapses same-source duplicates deterministically', () => {
    const h: ParsedHighlight = { kind: 'highlight', quote: 'Same passage here', locationStart: 10 };
    const { survivors, collapsedCount } = collapseSameSourceDuplicates([h, { ...h }, { ...h }], 'kindle-clippings');
    expect(survivors).toHaveLength(1);
    expect(collapsedCount).toBe(2);
  });

  it('adds, then is idempotent, and preserves locally overridden fields', () => {
    const incoming: ParsedHighlight[] = [
      { kind: 'highlight', quote: 'A memorable line', note: 'imported note', color: 'blue', externalKey: '7', locationStart: 3 },
    ];
    const first = mergeImportedHighlights([], incoming, { sourceKind: 'readwise-csv' });
    expect(first.added).toHaveLength(1);
    expect(first.records).toHaveLength(1);

    const second = mergeImportedHighlights(first.records, incoming, { sourceKind: 'readwise-csv' });
    expect(second.added).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.records).toEqual(first.records);

    const overridden = [
      {
        ...first.records[0],
        note: 'my edited note',
        color: 'rose',
        overriddenFields: ['note', 'color'],
      },
    ];
    const third = mergeImportedHighlights(
      overridden,
      [{ ...incoming[0], note: 'another imported note', color: 'green', chapter: 'Chapter 9' }],
      { sourceKind: 'readwise-csv' }
    );
    expect(third.records[0].note).toBe('my edited note');
    expect(third.records[0].color).toBe('rose');
    expect(third.records[0].chapter).toBe('Chapter 9');
  });

  it('proposes cross-source duplicates instead of silently merging', () => {
    const existing = [
      {
        id: 'local-1',
        sourceKind: 'kindle-clippings' as SourceKind,
        quote: 'Shared passage across sources',
        kind: 'highlight' as const,
        locationStart: 10,
      },
    ];
    const result = mergeImportedHighlights(
      existing,
      [{ kind: 'highlight', quote: 'Shared passage across sources', locationStart: 10, externalKey: '99' }],
      { sourceKind: 'readwise-csv' }
    );
    expect(result.records).toHaveLength(1);
    expect(result.added).toEqual([]);
    expect(result.proposedCrossSourceDuplicates).toHaveLength(1);
    expect(result.proposedCrossSourceDuplicates[0].existingId).toBe('local-1');
    expect(result.proposedCrossSourceDuplicates[0].reason).toBe('same_quote');
  });

  it('source removal flags but never deletes', () => {
    const first = mergeImportedHighlights(
      [],
      [
        { kind: 'highlight', quote: 'First line', externalKey: '1' },
        { kind: 'highlight', quote: 'Second line', externalKey: '2' },
      ],
      { sourceKind: 'readwise-csv' }
    );
    const afterRemoval = mergeImportedHighlights(
      first.records,
      [{ kind: 'highlight', quote: 'First line', externalKey: '1' }],
      { sourceKind: 'readwise-csv', completeSnapshot: true }
    );
    expect(afterRemoval.records).toHaveLength(2);
    expect(afterRemoval.missingFromSource).toHaveLength(1);
    expect(afterRemoval.missingFromSource[0].quote).toBe('Second line');
    expect(afterRemoval.missingFromSource[0].sourceRemoved).toBe(true);

    const flagged = applySourceRemoval(first.records, 'readwise-csv');
    expect(flagged).toHaveLength(2);
    expect(flagged.every((r) => r.sourceRemoved)).toBe(true);
    expect(flagged.map((r) => r.quote)).toEqual(first.records.map((r) => r.quote));
  });

  it('fingerprints are stable under normalization-equivalent text', () => {
    const a = highlightFingerprint({ kind: 'highlight', quote: '“Hello,”  she said.', locationStart: 5 });
    const b = highlightFingerprint({ kind: 'highlight', quote: '"HELLO," she said.', locationStart: 5 });
    expect(a).toBe(b);
    expect(textFingerprint('A  B\nC')).toBe(textFingerprint('a b c'));
  });
});

// ---------------------------------------------------------------------------
// Candidates: examples
// ---------------------------------------------------------------------------

describe('readingImport candidates: examples', () => {
  it('ranks the matching book first and never rates a different-author same-title book high', () => {
    const texts = ['The harbour lights remained lit through the winter.', 'Another paragraph follows here.'];
    const correct = makeDoc({ title: 'Winter Lights', author: 'Ada Lovelace', texts, hash: 'correct-hash' });
    const wrongAuthor = makeDoc({ title: 'Winter Lights', author: 'Charles Babbage', texts, hash: 'wrong-hash' });
    const other = makeDoc({ title: 'Cooking Rice', author: 'Ada Lovelace', texts: ['Boil water and add rice.'], hash: 'other-hash' });
    const book: ParsedBook = {
      title: 'Winter Lights',
      author: 'Ada Lovelace',
      highlights: [{ kind: 'highlight', quote: texts[0] }],
    };
    const ranked = rankBookCandidates(book, [wrongAuthor, other, correct]);
    expect(ranked[0].docHash).toBe('correct-hash');
    expect(ranked[0].tier).toBe('high');
    const wrong = ranked.find((r) => r.docHash === 'wrong-hash');
    expect(wrong?.authorMismatch).toBe(true);
    expect(wrong?.tier).not.toBe('high');
  });

  it('identifier match is decisive evidence when the author is absent', () => {
    const doc = makeDoc({ title: 'Some Book', texts: ['A passage inside the some book.'], hash: 'the-hash-value' });
    const book: ParsedBook = {
      title: 'Some Book',
      identifiers: { bookId: 'the-hash-value' },
      highlights: [],
    };
    const ranked = rankBookCandidates(book, [doc]);
    expect(ranked[0].identifierMatch).toBe(true);
    expect(ranked[0].confidence).toBeGreaterThanOrEqual(0.8);
  });
});

// ---------------------------------------------------------------------------
// Property-based tests
// ---------------------------------------------------------------------------

describe('readingImport parsers: properties', () => {
  it('generated My Clippings round-trip', () => {
    const entryArb = fc.record({
      kind: fc.constantFrom('highlight', 'note', 'bookmark') as fc.Arbitrary<'highlight' | 'note' | 'bookmark'>,
      lines: fc.array(sentenceArb, { minLength: 1, maxLength: 3 }),
      start: fc.integer({ min: 1, max: 900 }),
      len: fc.integer({ min: 0, max: 12 }),
    });
    const titleArb = fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((w) => w.join(' '));
    fc.assert(
      fc.property(titleArb, wordArb, fc.array(entryArb, { minLength: 1, maxLength: 4 }), (titleWords, authorWord, entries) => {
        const title = titleWords.charAt(0).toUpperCase() + titleWords.slice(1);
        const author = authorWord.charAt(0).toUpperCase() + authorWord.slice(1);
        const dateRaw = 'Tuesday, January 2, 2024 10:11:12 AM';
        const chunks = entries.map((e) => {
          const word = e.kind === 'highlight' ? 'Highlight' : e.kind === 'note' ? 'Note' : 'Bookmark';
          const loc = e.len > 0 ? `Location ${e.start}-${e.start + e.len}` : `Location ${e.start}`;
          const body = e.kind === 'bookmark' ? '' : e.lines.join('\n');
          return `${title} (${author})\n- Your ${word} on ${loc} | Added on ${dateRaw}\n\n${body}\n==========`;
        });
        const imp = parseKindleClippings(chunks.join('\n'));
        expectValidImport(imp);
        expect(imp.books).toHaveLength(1);
        expect(imp.books[0].title).toBe(title);
        expect(imp.books[0].author).toBe(author);
        expect(imp.books[0].highlights).toHaveLength(entries.length);
        entries.forEach((e, idx) => {
          const h = imp.books[0].highlights[idx];
          expect(h.kind).toBe(e.kind);
          expect(h.locationStart).toBe(e.start);
          if (e.len > 0) expect(h.locationEnd).toBe(e.start + e.len);
          expect(h.createdAt).toBe(parseImportedDate(dateRaw));
          const expectedBody = cleanImportedText(e.kind === 'bookmark' ? '' : e.lines.join('\n'));
          if (e.kind === 'highlight') expect(h.quote).toBe(expectedBody);
          if (e.kind === 'note') expect(h.note).toBe(expectedBody);
        });
      }),
      PBT_OPTIONS
    );
  });

  it('generated CSV round-trips with flexible headers and hostile field text', () => {
    const hostileTextArb = fc
      .stringOf(fc.constantFrom(...'abcde ,"\n\txyz'.split('')), { minLength: 4, maxLength: 40 })
      .map((s) => `word ${s} end`);
    const rowArb = fc.record({
      quoteText: hostileTextArb,
      noteText: hostileTextArb,
      useNoteOnly: fc.boolean(),
      locationStart: fc.integer({ min: 1, max: 900 }),
      chapterWord: wordArb,
      colorWord: fc.constantFrom('yellow', 'blue', 'pink', 'orange'),
    });
    const headerChoicesArb = fc.record({
      title: fc.constantFrom('Title', 'Book Title', 'book_title'),
      author: fc.constantFrom('Author', 'author'),
      quote: fc.constantFrom('Highlight', 'highlight_text', 'quote'),
      note: fc.constantFrom('Note', 'note_text'),
      inputId: fc.constantFrom('Highlight ID', 'highlight_id'),
    });
    fc.assert(
      fc.property(
        fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((w) => w.join(' ')),
        wordArb,
        fc.array(rowArb, { minLength: 1, maxLength: 4 }),
        headerChoicesArb,
        (titleWords, authorWord, rows, headers) => {
          const title = titleWords;
          const header = [
            headers.inputId,
            headers.title,
            headers.author,
            headers.quote,
            headers.note,
            'Location',
            'Chapter',
            'Color',
            'Highlight Type',
            'Date',
          ];
          const lines = [hexCells(header)];
          rows.forEach((r, idx) => {
            const isNoteOnly = r.useNoteOnly;
            lines.push(
              hexCells([
                String(idx + 1),
                title,
                authorWord,
                isNoteOnly ? '' : r.quoteText,
                r.noteText,
                `${r.locationStart}-${r.locationStart + 2}`,
                `Chapter ${r.chapterWord}`,
                r.colorWord,
                isNoteOnly ? 'note' : 'highlight',
                '2024-01-02T10:11:12.000Z',
              ])
            );
          });
          const imp = parseReadwiseCsv(lines.join('\r\n'));
          expectValidImport(imp);
          expect(imp.books).toHaveLength(1);
          expect(imp.books[0].title).toBe(title);
          expect(imp.books[0].highlights).toHaveLength(rows.length);
          rows.forEach((r, idx) => {
            const h = imp.books[0].highlights[idx];
            expect(h.externalKey).toBe(String(idx + 1));
            expect(h.locationStart).toBe(r.locationStart);
            expect(h.color).toBe(r.colorWord);
            expect(h.note).toBe(cleanImportedText(r.noteText));
            if (r.useNoteOnly) {
              expect(h.kind).toBe('note');
              expect(h.quote).toBeUndefined();
            } else {
              expect(h.kind).toBe('highlight');
              expect(h.quote).toBe(cleanImportedText(r.quoteText));
            }
          });
        }
      ),
      PBT_OPTIONS
    );
  });

  it('generated Kindle Notebook HTML round-trips across nesting templates', () => {
    const entryArb = fc.record({
      kind: fc.constantFrom('highlight', 'note') as fc.Arbitrary<'highlight' | 'note'>,
      text: sentenceArb.map((s) => `${s}.`),
      start: fc.integer({ min: 1, max: 900 }),
    });
    fc.assert(
      fc.property(
        fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((w) => w.join(' ')),
        wordArb,
        fc.array(entryArb, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 2 }),
        (title, author, entries, template) => {
          const dateRaw = 'Tuesday, January 2, 2024 10:11:12 AM';
          const entryHtml = (e: (typeof entries)[number]): string => {
            const word = e.kind === 'highlight' ? 'Highlight' : 'Note';
            const heading = `Your ${word} on Location ${e.start}-${e.start + 2} | Added on ${dateRaw}`;
            const body = escapeHtmlText(e.text);
            if (template === 0) {
              return `<div class="note"><div class="noteHeading">${heading}</div><div class="noteText">${body}</div></div>`;
            }
            if (template === 1) {
              return `<section><div class="note"><div><span class="noteHeading">${heading}</span></div><div><div><p class="noteText">${body}</p></div></div></div></section>`;
            }
            return `<div>${heading}</div><blockquote>${body}</blockquote>`;
          };
          const html = `<html><body><h1>${escapeHtmlText(title)}</h1><p class="author">by ${escapeHtmlText(author)}</p><h2>Chapter One</h2>${entries.map(entryHtml).join('\n')}</body></html>`;
          const imp = parseKindleNotebookHtml(html);
          expectValidImport(imp);
          expect(imp.books).toHaveLength(1);
          expect(imp.books[0].title).toBe(title);
          expect(imp.books[0].author).toBe(author);
          expect(imp.books[0].highlights).toHaveLength(entries.length);
          entries.forEach((e, idx) => {
            const h = imp.books[0].highlights[idx];
            expect(h.kind).toBe(e.kind);
            expect(h.locationStart).toBe(e.start);
            expect(h.locationEnd).toBe(e.start + 2);
            if (e.kind === 'highlight') expect(h.quote).toBe(e.text);
            else expect(h.note).toBe(e.text);
          });
        }
      ),
      PBT_OPTIONS
    );
  });

  it('arbitrary malformed text terminates with only valid records', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 400 }), (text) => {
        for (const parse of [parseKindleClippings, parseKindleNotebookHtml, parseReadwiseCsv]) {
          expect(() => parse(text)).not.toThrow();
          expectValidImport(parse(text));
        }
        for (const name of ['a.txt', 'a.html', 'a.csv', 'a.bin']) {
          expect(() => parseImportFile(name, text)).not.toThrow();
          expectValidImport(parseImportFile(name, text));
        }
      }),
      PBT_OPTIONS
    );
  });

  it('HTML script/style payloads never become imported text', () => {
    const blockArb = fc.record({
      tag: fc.constantFrom('p', 'div', 'h2', 'blockquote', 'li'),
      text: sentenceArb,
    });
    fc.assert(
      fc.property(
        fc.array(blockArb, { minLength: 0, maxLength: 4 }),
        fc.stringOf(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')), { minLength: 6, maxLength: 12 }),
        (blocks, payloadWord) => {
          const payload = `zxpayload${payloadWord}`;
          const inner = blocks.map((b) => `<${b.tag}>${escapeHtmlText(b.text)}</${b.tag}>`).join('');
          const html = `<html><head><style>.x{content:"${payload}"}</style></head><body><h1>Some Title</h1>${inner}<script>var t="${payload}";</script></body></html>`;
          const imp = parseKindleNotebookHtml(html);
          expectValidImport(imp);
          expect(JSON.stringify(imp)).not.toContain(payload);
          expect(JSON.stringify(imp)).not.toContain('<script');
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('readingImport alignment: properties', () => {
  // Words from a restricted alphabet (no 'q', no digits) plus per-block
  // dedupe + a q{idx}q suffix make every token provably unique to its
  // block, so a quote slice occurs exactly once in the document.
  // Fixed-length words: distinct same-length tokens cannot occur as
  // substrings of one another, so token/suffix uniqueness is airtight.
  const uniqueWordArb = fc.stringOf(fc.constantFrom('a', 'b', 'c', 'd', 'e'), {
    minLength: 5,
    maxLength: 5,
  });
  const blocksArb = fc.array(fc.array(uniqueWordArb, { minLength: 6, maxLength: 10 }), {
    minLength: 2,
    maxLength: 7,
  });

  function uniqueTexts(matrix: string[][]): string[] {
    return matrix.map((words, idx) =>
      `${[...new Set(words)].map((w) => `${w}q${idx}q`).join(' ')}.`
    );
  }

  it('every exact placed segment verifies, and unrelated insertions do not move the match content', () => {
    fc.assert(
      fc.property(
        blocksArb,
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(sentenceArb, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 7 }),
        (matrix, targetRaw, startRaw, quoteLenRaw, junkSentences, insertPosRaw) => {
          const texts = uniqueTexts(matrix);
          const target = targetRaw % texts.length;
          const targetWords = texts[target].replace(/\.$/, '').split(' ');
          const startWord = startRaw % Math.max(1, targetWords.length - 1);
          const quote = targetWords
            .slice(startWord, startWord + 1 + (quoteLenRaw % 4))
            .join(' ');
          const doc = makeDoc({ texts });
          const before = alignQuoteToDocument(quote, doc);
          expect(before.status).toBe('placed');
          expect(before.method).toBe('exact');
          expect(before.segments).toHaveLength(1);
          const seg = before.segments[0];
          expect(seg.block_index).toBe(target);
          expect(normalizeText(doc.blocks[seg.block_index].text.slice(seg.start_offset, seg.end_offset))).toBe(
            seg.normalizedText
          );
          expect(seg.normalizedText).toBe(normalizeText(quote));

          const junk = junkSentences.map((s, i) => `${s} junk${i}zz.`);
          const insertPos = insertPosRaw % (texts.length + 1);
          const texts2 = [...texts.slice(0, insertPos), ...junk, ...texts.slice(insertPos)];
          const doc2 = makeDoc({ texts: texts2 });
          const after = alignQuoteToDocument(quote, doc2);
          expect(after.status).toBe('placed');
          expect(after.segments).toHaveLength(1);
          expect(after.segments[0].normalizedText).toBe(before.segments[0].normalizedText);
          const expectedIndex = target + (insertPos <= target ? junk.length : 0);
          expect(after.segments[0].block_index).toBe(expectedIndex);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('multi-block exact quotes reconstruct from their segments', () => {
    const threePlusBlocksArb = fc.array(fc.array(uniqueWordArb, { minLength: 6, maxLength: 10 }), {
      minLength: 3,
      maxLength: 7,
    });
    fc.assert(
      fc.property(threePlusBlocksArb, fc.integer({ min: 0, max: 4 }), (matrix, raw) => {
        const texts = uniqueTexts(matrix);
        const first = raw % (texts.length - 2);
        const words = (t: string) => t.split(' ');
        const quoteWords = [
          ...words(texts[first]).slice(-2),
          ...words(texts[first + 1]),
          ...words(texts[first + 2]).slice(0, 2),
        ];
        const quote = quoteWords.join(' ');
        const doc = makeDoc({ texts });
        const alignment = alignQuoteToDocument(quote, doc);
        expect(alignment.status).toBe('placed');
        expect(alignment.method).toBe('exact');
        expect(alignment.segments.length).toBeGreaterThanOrEqual(2);
        expect(alignment.segments.map((s) => s.normalizedText).join(' ')).toBe(normalizeText(quote));
        for (const seg of alignment.segments) {
          expect(normalizeText(doc.blocks[seg.block_index].text.slice(seg.start_offset, seg.end_offset))).toBe(
            seg.normalizedText
          );
        }
      }),
      PBT_OPTIONS
    );
  });

  it('repeated ambiguous quotes are never auto-placed without context', () => {
    fc.assert(
      fc.property(sentenceArb, fc.array(wordArb, { minLength: 3, maxLength: 6 }), fc.integer({ min: 1, max: 2 }), (sentence, fillerWords, ordinalRaw) => {
        const repeated = `${sentence}.`;
        const filler = `${fillerWords.map((w, i) => `${w}f${i}f`).join(' ')} distinct filler text.`;
        const doc = makeDoc({ texts: [repeated, filler, repeated] });
        const alignment = alignQuoteToDocument(repeated, doc);
        expect(alignment.status).toBe('needs_review');
        expect(alignment.segments).toEqual([]);
        expect(alignment.occurrenceCount).toBe(2);
        expect(alignment.alternatives.length).toBeGreaterThanOrEqual(2);

        const ordinal = 1 + (ordinalRaw % 2);
        const placed = alignQuoteToDocument(repeated, doc, { ordinal });
        expect(placed.status).toBe('placed');
        expect(placed.segments[0].block_index).toBe(ordinal === 1 ? 0 : 2);
      }),
      PBT_OPTIONS
    );
  });

  it('arbitrary quotes and documents map to valid outcomes without loss', () => {
    const smallWord = fc.stringOf(fc.constantFrom('a', 'b', 'c'), { minLength: 2, maxLength: 5 });
    fc.assert(
      fc.property(
        fc.array(fc.array(smallWord, { minLength: 2, maxLength: 6 }), { minLength: 1, maxLength: 5 }),
        fc.array(smallWord, { minLength: 1, maxLength: 6 }),
        (matrix, quoteWords) => {
          const texts = matrix.map((w) => w.join(' '));
          const quote = quoteWords.join(' ');
          const doc = makeDoc({ texts });
          const alignment = alignQuoteToDocument(quote, doc);
          expect(['placed', 'needs_review', 'quote_only']).toContain(alignment.status);
          expect(alignment.confidence).toBeGreaterThanOrEqual(0);
          expect(alignment.confidence).toBeLessThanOrEqual(1);
          expect(alignment.reasons.length).toBeGreaterThan(0);
          if (alignment.status === 'placed') {
            expect(alignment.segments.length).toBeGreaterThan(0);
            for (const seg of alignment.segments) {
              const block = doc.blocks[seg.block_index];
              expect(block).toBeDefined();
              expect(seg.start_offset).toBeGreaterThanOrEqual(0);
              expect(seg.end_offset).toBeLessThanOrEqual(block.text.length);
              expect(seg.end_offset).toBeGreaterThan(seg.start_offset);
              if (seg.method === 'exact') {
                expect(normalizeText(block.text.slice(seg.start_offset, seg.end_offset))).toBe(seg.normalizedText);
              }
            }
            if (alignment.method === 'exact') {
              expect(alignment.segments.map((s) => s.normalizedText).join(' ')).toBe(normalizeText(quote));
            }
          } else {
            expect(alignment.segments).toEqual([]);
          }
          for (const alt of alignment.alternatives) {
            for (const seg of alt.segments) {
              const block = doc.blocks[seg.block_index];
              expect(seg.start_offset).toBeGreaterThanOrEqual(0);
              expect(seg.end_offset).toBeLessThanOrEqual(block.text.length);
            }
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});

describe('readingImport merge: properties', () => {
  const highlightRecordArb = fc
    .record({
      kind: fc.constantFrom('highlight', 'note') as fc.Arbitrary<'highlight' | 'note'>,
      quote: sentenceArb,
      note: fc.option(sentenceArb),
      start: fc.integer({ min: 1, max: 900 }),
      len: fc.integer({ min: 0, max: 10 }),
      external: fc.option(
        fc.stringOf(fc.constantFrom(...'0123456789'.split('')), { minLength: 1, maxLength: 6 })
      ),
      chapter: fc.option(wordArb),
      color: fc.option(fc.constantFrom('yellow', 'blue', 'pink')),
    })
    .map((r): ParsedHighlight => {
      const h: ParsedHighlight = {
        kind: r.kind,
        quote: r.quote,
        locationStart: r.start,
      };
      if (r.len > 0) h.locationEnd = r.start + r.len;
      if (r.note != null) h.note = r.note;
      if (r.external != null) h.externalKey = r.external;
      if (r.chapter != null) h.chapter = r.chapter;
      if (r.color != null) h.color = r.color;
      return h;
    });

  const incomingArb = fc.array(highlightRecordArb, { minLength: 0, maxLength: 6 });

  it('merge is idempotent', () => {
    fc.assert(
      fc.property(incomingArb, fc.constantFrom('readwise-csv', 'kindle-clippings') as fc.Arbitrary<SourceKind>, (incoming, sourceKind) => {
        const first = mergeImportedHighlights([], incoming, { sourceKind });
        const second = mergeImportedHighlights(first.records, incoming, { sourceKind });
        expect(second.records).toEqual(first.records);
        expect(second.added).toEqual([]);
        expect(second.updated).toEqual([]);
      }),
      PBT_OPTIONS
    );
  });

  it('merge is order-independent', () => {
    fc.assert(
      fc.property(incomingArb, fc.constantFrom('readwise-csv', 'kindle-clippings') as fc.Arbitrary<SourceKind>, fc.integer({ min: 0, max: 5 }), (incoming, sourceKind, rotateRaw) => {
        const rotated =
          incoming.length === 0
            ? []
            : [...incoming.slice(rotateRaw % incoming.length), ...incoming.slice(0, rotateRaw % incoming.length)];
        const a = mergeImportedHighlights([], incoming, { sourceKind });
        const b = mergeImportedHighlights([], [...incoming].reverse(), { sourceKind });
        const c = mergeImportedHighlights([], rotated, { sourceKind });
        expect(b.records).toEqual(a.records);
        expect(c.records).toEqual(a.records);
        expect(b.duplicatesCollapsed).toBe(a.duplicatesCollapsed);
        expect(b.proposedCrossSourceDuplicates).toEqual(a.proposedCrossSourceDuplicates);
      }),
      PBT_OPTIONS
    );
  });

  it('locally overridden fields are preserved under merge', () => {
    fc.assert(
      fc.property(sentenceArb, sentenceArb, sentenceArb, sentenceArb, (quote, localNote, importedNote, importedChapter) => {
        const existing = [
          {
            id: 'local-override-1',
            sourceKind: 'readwise-csv' as SourceKind,
            externalKey: '4242',
            kind: 'highlight' as const,
            quote,
            note: localNote,
            color: 'rose',
            locationStart: 12,
            overriddenFields: ['note', 'color'],
          },
        ];
        const result = mergeImportedHighlights(
          existing,
          [
            {
              kind: 'highlight',
              quote,
              note: importedNote,
              color: 'blue',
              chapter: importedChapter,
              externalKey: '4242',
              locationStart: 12,
            },
          ],
          { sourceKind: 'readwise-csv' }
        );
        expect(result.records).toHaveLength(1);
        expect(result.records[0].note).toBe(localNote);
        expect(result.records[0].color).toBe('rose');
        expect(result.records[0].chapter).toBe(importedChapter);
      }),
      PBT_OPTIONS
    );
  });

  it('source removal never deletes local records (complete snapshot)', () => {
    fc.assert(
      fc.property(incomingArb, fc.integer({ min: 0, max: 10 }), (incoming, keepRaw) => {
        const first = mergeImportedHighlights([], incoming, { sourceKind: 'readwise-csv' });
        const keepCount = first.records.length === 0 ? 0 : keepRaw % (first.records.length + 1);
        const keptQuotes = new Set(first.records.slice(0, keepCount).map((r) => r.id));
        const keptIncoming: ParsedHighlight[] = first.records
          .slice(0, keepCount)
          .map((r) => ({
            kind: r.kind ?? 'highlight',
            quote: r.quote,
            note: r.note,
            externalKey: r.externalKey,
            locationStart: r.locationStart,
            locationEnd: r.locationEnd,
          }));
        const after = mergeImportedHighlights(first.records, keptIncoming, {
          sourceKind: 'readwise-csv',
          completeSnapshot: true,
        });
        // Nothing deleted: every previous id is still present.
        expect(after.records.map((r) => r.id).sort()).toEqual(first.records.map((r) => r.id).sort());
        for (const missing of after.missingFromSource) {
          expect(missing.sourceRemoved).toBe(true);
          expect(after.records.some((r) => r.id === missing.id)).toBe(true);
        }
        expect(after.missingFromSource.map((r) => r.id).sort()).toEqual(
          first.records.filter((r) => !keptQuotes.has(r.id)).map((r) => r.id).sort()
        );
      }),
      PBT_OPTIONS
    );
  });

  it('fingerprint is stable under normalization-equivalent text', () => {
    fc.assert(
      fc.property(sentenceArb, (sentence) => {
        const base = `${sentence} 'quoted' "speech" end`;
        const variant = base
          .toUpperCase()
          .replace(/'/g, '’')
          .replace(/"/g, '“')
          .split(' ')
          .join('  \n\t ');
        expect(textFingerprint(variant)).toBe(textFingerprint(base));
        expect(
          highlightFingerprint({ kind: 'highlight', quote: variant, locationStart: 7 })
        ).toBe(highlightFingerprint({ kind: 'highlight', quote: base, locationStart: 7 }));
      }),
      PBT_OPTIONS
    );
  });
});

describe('readingImport candidates: properties', () => {
  it('ranking is deterministic under input permutation', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            titleWord: wordArb,
            authorWord: wordArb,
            sentences: fc.array(sentenceArb, { minLength: 1, maxLength: 3 }),
          }),
          { minLength: 3, maxLength: 3 }
        ),
        fc.integer({ min: 0, max: 2 }),
        (specs, correctRaw) => {
          const correctIdx = correctRaw % specs.length;
          const docs = specs.map((s, idx) => {
            const texts = s.sentences.map((sent) =>
              sent
                .split(' ')
                .map((w) => `${w}d${idx}d`)
                .join(' ')
            );
            return makeDoc({
              title: `Title ${s.titleWord} ${idx}`,
              author: `${s.authorWord} Author${idx}`,
              texts,
              hash: `hash-${idx}`,
            });
          });
          const correct = specs[correctIdx];
          const book: ParsedBook = {
            title: `Title ${correct.titleWord} ${correctIdx}`,
            author: `${correct.authorWord} Author${correctIdx}`,
            highlights: docs[correctIdx].blocks.map((b) => ({ kind: 'highlight' as const, quote: b.text })),
          };
          const rankedA = rankBookCandidates(book, docs);
          const reversedBook: ParsedBook = {
            ...book,
            highlights: [...book.highlights].reverse(),
          };
          const rankedB = rankBookCandidates(reversedBook, [...docs].reverse());
          expect(rankedB).toEqual(rankedA);
          expect(rankedA[0].docHash).toBe(`hash-${correctIdx}`);
          expect(rankedA[0].tier).toBe('high');
        }
      ),
      PBT_OPTIONS
    );
  });

  it('author dominance: same title and quotes, different author is never high', () => {
    fc.assert(
      fc.property(sentenceArb, wordArb, wordArb, (sentence, authorAWord, authorBWord) => {
        fc.pre(authorAWord !== authorBWord);
        const texts = [`${sentence}.`, 'A second shared paragraph follows.'];
        const docA = makeDoc({ title: 'Shared Title', author: `${authorAWord} Writer`, texts, hash: 'author-a' });
        const docB = makeDoc({ title: 'Shared Title', author: `${authorBWord} Writer`, texts, hash: 'author-b' });
        const book: ParsedBook = {
          title: 'Shared Title',
          author: `${authorAWord} Writer`,
          highlights: [{ kind: 'highlight', quote: texts[0] }],
        };
        const ranked = rankBookCandidates(book, [docB, docA]);
        expect(ranked[0].docHash).toBe('author-a');
        expect(ranked[0].tier).toBe('high');
        const other = ranked.find((r) => r.docHash === 'author-b');
        expect(other?.authorMismatch).toBe(true);
        expect(other?.tier).not.toBe('high');
        expect(other?.confidence).toBeLessThan(0.8);
      }),
      PBT_OPTIONS
    );
  });
});


describe('readingImport review fixes', () => {
  const repeatedDoc = (repeated: string, filler: string) =>
    makeDoc({ texts: [repeated, filler, repeated] });

  it('repeated quote with no locations stays needs_review; explicit contextFor ordinal is honored', () => {
    const repeated = 'The door opened slowly.';
    const doc = repeatedDoc(repeated, 'Something entirely different happened here.');
    const book: ParsedBook = {
      title: 'Repeated Book',
      highlights: [
        { kind: 'highlight', quote: repeated, ordinal: 1 },
        { kind: 'highlight', quote: repeated, ordinal: 2 },
      ],
    };
    const auto = alignBookHighlights(book, doc);
    expect(auto.placed).toBe(0);
    expect(auto.needsReview).toBe(2);
    for (const entry of auto.entries) {
      expect(entry.alignment.status).toBe('needs_review');
      expect(entry.alignment.segments).toEqual([]);
      expect(entry.alignment.alternatives.length).toBeGreaterThanOrEqual(2);
    }

    const explicit = alignBookHighlights(book, doc, {
      contextFor: (_h, index) => ({ ordinal: index === 0 ? 2 : 1 }),
    });
    expect(explicit.placed).toBe(2);
    expect(explicit.entries[0].alignment.segments[0].block_index).toBe(2);
    expect(explicit.entries[1].alignment.segments[0].block_index).toBe(0);
  });

  it('location-derived order places repeated quotes regardless of raw order; parser ordinal follows locations', () => {
    const repeated = 'The door opened slowly.';
    const doc = repeatedDoc(repeated, 'Something entirely different happened here.');
    const book: ParsedBook = {
      title: 'Repeated Book',
      highlights: [
        { kind: 'highlight', quote: repeated, locationStart: 900 },
        { kind: 'highlight', quote: repeated, locationStart: 100 },
      ],
    };
    const result = alignBookHighlights(book, doc);
    expect(result.placed).toBe(2);
    expect(result.entries[0].alignment.segments[0].block_index).toBe(2);
    expect(result.entries[1].alignment.segments[0].block_index).toBe(0);

    const clippingsText = [
      'Repeated Book (Some Author)',
      '- Your Highlight on Location 900 | Added on Tuesday, January 2, 2024 10:11:12 AM',
      '',
      repeated,
      '==========',
      'Repeated Book (Some Author)',
      '- Your Highlight on Location 100 | Added on Tuesday, January 2, 2024 10:11:12 AM',
      '',
      repeated,
      '==========',
    ].join('\n');
    const parsed = parseKindleClippings(clippingsText);
    expect(parsed.books[0].highlights.map((h) => h.ordinal)).toEqual([2, 1]);
    const parsedAlignment = alignBookHighlights(parsed.books[0], doc);
    expect(parsedAlignment.entries[0].alignment.segments[0].block_index).toBe(2);
    expect(parsedAlignment.entries[1].alignment.segments[0].block_index).toBe(0);

    const noLocationText = [
      'Repeated Book (Some Author)',
      '- Your Highlight on page 3 | Added on Tuesday, January 2, 2024 10:11:12 AM',
      '',
      repeated,
      '==========',
      'Repeated Book (Some Author)',
      '- Your Highlight on page 9 | Added on Tuesday, January 2, 2024 10:11:12 AM',
      '',
      repeated,
      '==========',
    ].join('\n');
    const noLocation = parseKindleClippings(noLocationText);
    expect(noLocation.books[0].highlights.map((h) => h.ordinal)).toEqual([undefined, undefined]);
    const noLocationAlignment = alignBookHighlights(noLocation.books[0], doc);
    expect(noLocationAlignment.placed).toBe(0);
    expect(noLocationAlignment.needsReview).toBe(2);
  });

  it('PBT: reversing raw order with no locations never auto-places; explicit contextFor ordinal is honored', () => {
    fc.assert(
      fc.property(sentenceArb, fc.array(wordArb, { minLength: 3, maxLength: 6 }), (sentence, fillerWords) => {
        const repeated = sentence + '.';
        const filler = fillerWords.map((w, i) => w + 'f' + i + 'f').join(' ') + ' distinct filler text.';
        const doc = repeatedDoc(repeated, filler);
        const forward: ParsedBook = {
          title: 'Repeated Book',
          highlights: [
            { kind: 'highlight', quote: repeated, ordinal: 1 },
            { kind: 'highlight', quote: repeated, ordinal: 2 },
          ],
        };
        const reversed: ParsedBook = {
          title: 'Repeated Book',
          highlights: [...forward.highlights].reverse(),
        };
        for (const book of [forward, reversed]) {
          const result = alignBookHighlights(book, doc);
          expect(result.placed).toBe(0);
          for (const entry of result.entries) {
            expect(entry.alignment.status).toBe('needs_review');
            expect(entry.alignment.segments).toEqual([]);
          }
          const explicit = alignBookHighlights(book, doc, {
            contextFor: (_h, index) => ({ ordinal: index + 1 }),
          });
          expect(explicit.placed).toBe(2);
          expect(explicit.entries[0].alignment.segments[0].block_index).toBe(0);
          expect(explicit.entries[1].alignment.segments[0].block_index).toBe(2);
        }
      }),
      PBT_OPTIONS
    );
  });

  it('PBT: location-derived order disambiguates even when raw order disagrees with locations', () => {
    fc.assert(
      fc.property(
        sentenceArb,
        fc.array(wordArb, { minLength: 3, maxLength: 6 }),
        fc.integer({ min: 1, max: 400 }),
        fc.integer({ min: 1, max: 500 }),
        (sentence, fillerWords, lowRaw, gap) => {
          const repeated = sentence + '.';
          const filler = fillerWords.map((w, i) => w + 'z' + i + 'z').join(' ') + ' distinct filler text.';
          const doc = repeatedDoc(repeated, filler);
          const low = lowRaw;
          const high = low + gap;
          const byLocation = (rawOrder: ParsedHighlight[]): Array<[number, number]> =>
            alignBookHighlights({ title: 'Repeated Book', highlights: rawOrder }, doc).entries.map((e) => [
              e.highlight.locationStart as number,
              e.alignment.segments[0]?.block_index ?? -1,
            ]);
          const forwardOrder: ParsedHighlight[] = [
            { kind: 'highlight', quote: repeated, locationStart: low },
            { kind: 'highlight', quote: repeated, locationStart: high },
          ];
          const reversedOrder: ParsedHighlight[] = [
            { kind: 'highlight', quote: repeated, locationStart: high },
            { kind: 'highlight', quote: repeated, locationStart: low },
          ];
          expect(byLocation(forwardOrder).sort((x, y) => x[0] - y[0])).toEqual([[low, 0], [high, 2]]);
          expect(byLocation(reversedOrder).sort((x, y) => x[0] - y[0])).toEqual([[low, 0], [high, 2]]);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('title-only candidate is capped below high; title+author and title+quotes can still be high', () => {
    const texts = ['The harbour lights remained lit through the winter.', 'Another paragraph follows here.'];
    const noAuthorDoc = makeDoc({ title: 'Winter Lights', texts, hash: 'title-only-hash' });
    const progressOnly: ParsedBook = { title: 'Winter Lights', progress: 0.5, highlights: [] };
    const titleOnly = rankBookCandidates(progressOnly, [noAuthorDoc])[0];
    expect(titleOnly.confidence).toBeLessThanOrEqual(0.6);
    expect(titleOnly.tier).not.toBe('high');
    expect(titleOnly.reasons).toContain('title_only_evidence');

    const authorDoc = makeDoc({ title: 'Winter Lights', author: 'Ada Lovelace', texts, hash: 'author-hash' });
    const oneSidedAuthor = rankBookCandidates(
      { title: 'Winter Lights', author: 'Ada Lovelace', highlights: [] },
      [noAuthorDoc]
    )[0];
    expect(oneSidedAuthor.tier).not.toBe('high');

    const titleAuthor = rankBookCandidates(
      { title: 'Winter Lights', author: 'Ada Lovelace', highlights: [] },
      [authorDoc]
    )[0];
    expect(titleAuthor.tier).toBe('high');

    const titleQuotes = rankBookCandidates(
      { title: 'Winter Lights', highlights: [{ kind: 'highlight', quote: texts[0] }] },
      [noAuthorDoc]
    )[0];
    expect(titleQuotes.tier).toBe('high');
  });

  it('PBT: title-only candidates never reach high', () => {
    fc.assert(
      fc.property(sentenceArb, wordArb, fc.integer({ min: 0, max: 2 }), (titleWords, authorWord, modeRaw) => {
        const title = titleWords;
        const mode = modeRaw % 3;
        const doc = makeDoc({
          title,
          texts: ['A paragraph inside the candidate document.'],
          hash: 'title-only-pbt-hash',
          author: mode === 2 ? 'Doc Author ' + authorWord : undefined,
        });
        const book: ParsedBook = {
          title,
          progress: 0.42,
          highlights: [],
          author: mode === 1 ? 'Book Author ' + authorWord : undefined,
        };
        const ranked = rankBookCandidates(book, [doc])[0];
        expect(ranked.confidence).toBeLessThanOrEqual(0.6);
        expect(ranked.tier).not.toBe('high');
        expect(ranked.reasons).toContain('title_only_evidence');
      }),
      PBT_OPTIONS
    );
  });

  it('PBT: author-conflicting candidates never reach high even with quote hits', () => {
    fc.assert(
      fc.property(sentenceArb, wordArb, wordArb, (sentence, aWord, bWord) => {
        fc.pre(aWord !== bWord);
        const texts = [sentence + '.', 'A second shared paragraph follows.'];
        const doc = makeDoc({
          title: 'Shared Title',
          author: bWord + ' Blackwood',
          texts,
          hash: 'conflict-hash',
        });
        const book: ParsedBook = {
          title: 'Shared Title',
          author: aWord + ' Ashworth',
          highlights: [{ kind: 'highlight', quote: texts[0] }],
        };
        const ranked = rankBookCandidates(book, [doc])[0];
        expect(ranked.authorMismatch).toBe(true);
        expect(ranked.tier).not.toBe('high');
        expect(ranked.confidence).toBeLessThan(0.8);
      }),
      PBT_OPTIONS
    );
  });

  it('Readwise progress is attributed to the correct book when rows interleave', () => {
    const csv = [
      'Title,Author,Highlight,Location,Progress',
      hexCells(['Book A', 'Author A', 'First passage of book a.', '10-12', '25']),
      hexCells(['Book B', 'Author B', 'First passage of book b.', '20-22', 'oops']),
      hexCells(['Book A', 'Author A', 'Second passage of book a.', '30-32', '99']),
      hexCells(['Book B', 'Author B', 'Second passage of book b.', '40-42', '75']),
    ].join('\n');
    const imp = parseReadwiseCsv(csv);
    expect(imp.books).toHaveLength(2);
    const bookA = imp.books.find((b) => b.title === 'Book A');
    const bookB = imp.books.find((b) => b.title === 'Book B');
    expect(bookA?.progress).toBe(0.25);
    expect(bookB?.progress).toBe(0.75);
    expect(bookA?.highlights).toHaveLength(2);
    expect(bookB?.highlights).toHaveLength(2);
  });
});
describe('readingImport adversarial fixes', () => {
  it('quote spanning a block_index gap (same chapter) is not placed', () => {
    const doc = makeDoc({ texts: ['The quote is', 'near the end of the passage.'] });
    doc.blocks[1].block_index = 50;
    expect(alignQuoteToDocument('is near', doc).status).toBe('quote_only');
    const longer = alignQuoteToDocument('quote is near the end', doc);
    expect(longer.status).not.toBe('placed');
    expect(longer.segments).toEqual([]);
  });

  it('quote spanning a chapter jump (consecutive indexes) is not placed', () => {
    const doc = makeDoc({
      texts: ['The quote is', 'near the end of the passage.'],
      chapterIndexes: [0, 5],
    });
    expect(alignQuoteToDocument('is near', doc).status).toBe('quote_only');
    const longer = alignQuoteToDocument('quote is near the end', doc);
    expect(longer.status).not.toBe('placed');
  });

  it('reviewer repro: block 10 chapter 0 to block 50 chapter 5 never auto-places', () => {
    const doc = makeDoc({
      texts: ['The quote is', 'near the end.'],
      chapterIndexes: [0, 5],
    });
    doc.blocks[0].block_index = 10;
    doc.blocks[1].block_index = 50;
    const alignment = alignQuoteToDocument('is near', doc);
    expect(alignment.status).not.toBe('placed');
    expect(alignment.segments).toEqual([]);
  });

  it('fuzzy matching cannot span a continuity barrier', () => {
    const doc = makeDoc({
      texts: [
        'The committee decided that the harbour lights would remain',
        'lit throughout the long winter season.',
      ],
      chapterIndexes: [0, 3],
    });
    const typoSpanning = alignQuoteToDocument(
      'lights would remain lit throughout the long winter',
      doc
    );
    expect(typoSpanning.status).not.toBe('placed');
    for (const seg of typoSpanning.segments) {
      expect(seg.block_index).toBeLessThanOrEqual(0);
    }
  });

  it('consecutive same-chapter multi-block highlight still places and reconstructs', () => {
    const doc = makeDoc({
      texts: [
        'Alpha bravo charlie delta echo foxtrot.',
        'Golf hotel india juliet kilo lima.',
        'Mike november oscar papa quebec romeo.',
      ],
      chapterIndexes: [0, 0, 0],
    });
    const quote = 'charlie delta echo foxtrot. Golf hotel india juliet kilo';
    const alignment = alignQuoteToDocument(quote, doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('exact');
    expect(alignment.segments).toHaveLength(2);
    expect(alignment.segments.map((s) => s.normalizedText).join(' ')).toBe(normalizeText(quote));
    for (const seg of alignment.segments) {
      expect(normalizeText(doc.blocks[seg.block_index].text.slice(seg.start_offset, seg.end_offset))).toBe(
        seg.normalizedText
      );
    }
  });

  it('merge preserves numeric location companions when location is overridden', () => {
    const existing = [
      {
        id: 'loc-1',
        sourceKind: 'readwise-csv' as SourceKind,
        externalKey: '5',
        kind: 'highlight' as const,
        quote: 'Local quote text',
        location: 'Location 10-12',
        locationStart: 10,
        locationEnd: 12,
        overriddenFields: ['location', 'quote'],
      },
    ];
    const incoming: ParsedHighlight[] = [
      {
        kind: 'highlight',
        quote: 'Imported quote text',
        location: 'Location 999-1000',
        locationStart: 999,
        locationEnd: 1000,
        externalKey: '5',
      },
    ];
    const result = mergeImportedHighlights(existing, incoming, { sourceKind: 'readwise-csv' });
    const record = result.records[0];
    expect(record.quote).toBe('Local quote text');
    expect(record.location).toBe('Location 10-12');
    expect(record.locationStart).toBe(10);
    expect(record.locationEnd).toBe(12);
    expect(record.fingerprint).toBe(
      highlightFingerprint({ kind: 'highlight', quote: 'Local quote text', locationStart: 10, locationEnd: 12 })
    );
    const again = mergeImportedHighlights(result.records, incoming, { sourceKind: 'readwise-csv' });
    expect(again.records).toEqual(result.records);
    expect(again.updated).toEqual([]);
  });

  it('PBT: location overrides preserve numeric companions and fingerprint stability', () => {
    fc.assert(
      fc.property(
        sentenceArb,
        sentenceArb,
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (localQuote, importedQuote, localStart, importedStart) => {
          const existing = [
            {
              id: 'loc-pbt-1',
              sourceKind: 'readwise-csv' as SourceKind,
              externalKey: '77',
              kind: 'highlight' as const,
              quote: localQuote,
              location: 'Location ' + localStart + '-' + (localStart + 2),
              locationStart: localStart,
              locationEnd: localStart + 2,
              overriddenFields: ['location', 'quote'],
            },
          ];
          const incoming: ParsedHighlight[] = [
            {
              kind: 'highlight',
              quote: importedQuote,
              location: 'Location ' + importedStart + '-' + (importedStart + 3),
              locationStart: importedStart,
              locationEnd: importedStart + 3,
              externalKey: '77',
            },
          ];
          const result = mergeImportedHighlights(existing, incoming, { sourceKind: 'readwise-csv' });
          const record = result.records[0];
          expect(record.locationStart).toBe(localStart);
          expect(record.locationEnd).toBe(localStart + 2);
          expect(record.location).toBe('Location ' + localStart + '-' + (localStart + 2));
          expect(record.quote).toBe(localQuote);
          expect(record.fingerprint).toBe(
            highlightFingerprint({
              kind: 'highlight',
              quote: localQuote,
              locationStart: localStart,
              locationEnd: localStart + 2,
            })
          );
          const again = mergeImportedHighlights(result.records, incoming, { sourceKind: 'readwise-csv' });
          expect(again.records).toEqual(result.records);
        }
      ),
      PBT_OPTIONS
    );
  });

  it('Greek final sigma matches exactly with verifiable segments', () => {
    const doc = makeDoc({ texts: ['\u039F \u03A3\u039F\u03A6\u039F\u03A3 \u039C\u0399\u039B\u0397\u03A3\u0395\u0399 \u03A3\u0397\u039C\u0395\u03A1\u0391.'] });
    const quote = '\u03A3\u039F\u03A6\u039F\u03A3';
    const alignment = alignQuoteToDocument(quote, doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('exact');
    expect(alignment.segments[0].normalizedText).toBe(normalizeText(quote));
    const seg = alignment.segments[0];
    expect(normalizeText(doc.blocks[0].text.slice(seg.start_offset, seg.end_offset))).toBe(seg.normalizedText);
  });

  it('decomposed Hangul matches composed quote (and vice versa) with verifiable segments', () => {
    const composed = '\uD55C\uAD6D';
    const decomposed = '\u1112\u1161\u11AB\u1100\u116E\u11A8';
    const decomposedDoc = makeDoc({ texts: ['word ' + decomposed + ' end'] });
    const a = alignQuoteToDocument(composed, decomposedDoc);
    expect(a.status).toBe('placed');
    expect(a.method).toBe('exact');
    expect(a.segments[0].text).toBe(decomposed);
    expect(normalizeText(a.segments[0].text)).toBe(a.segments[0].normalizedText);

    const composedDoc = makeDoc({ texts: ['word ' + composed + ' end'] });
    const b = alignQuoteToDocument(decomposed, composedDoc);
    expect(b.status).toBe('placed');
    expect(b.segments[0].text).toBe(composed);
    expect(normalizeText(b.segments[0].text)).toBe(b.segments[0].normalizedText);
  });

  it('decomposed combining marks match composed quote with verifiable segments', () => {
    const acute = String.fromCodePoint(0x301);
    const doc = makeDoc({ texts: ['Cafe' + acute + ' au lait'] });
    const quote = 'Caf' + String.fromCodePoint(0xe9);
    const alignment = alignQuoteToDocument(quote, doc);
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('exact');
    const seg = alignment.segments[0];
    expect(seg.text).toBe('Cafe' + acute);
    expect(normalizeText(seg.text)).toBe(seg.normalizedText);
    expect(seg.normalizedText).toBe(normalizeText(quote));
  });

  it('PBT: Unicode documents/quotes (Greek, Hangul, combining marks, emoji) place exactly and verify', () => {
    const cp = (...codes: number[]) => String.fromCodePoint(...codes);
    const greekSophos = cp(0x3a3, 0x39f, 0x3a6, 0x39f, 0x3a3);
    const greekAsa = cp(0x391, 0x3a3, 0x391);
    const hangulComposed = cp(0xd55c, 0xad6d);
    const hangulDecomposed = cp(0x1112, 0x1161, 0x11ab, 0x1100, 0x116e, 0x11a8);
    const eDecomposed = 'e' + cp(0x301);
    const eComposed = cp(0xe9);
    const angstromDecomposed = 'A' + cp(0x30a);
    const angstromComposed = cp(0xc5);
    const emoji = cp(0x1f44b);
    const pairs: Array<[string, string]> = [
      [greekSophos, greekSophos],
      [greekAsa, greekAsa],
      [hangulDecomposed, hangulComposed],
      [hangulComposed, hangulDecomposed],
      [eDecomposed, eComposed],
      [eComposed, eDecomposed],
      [angstromDecomposed, angstromComposed],
      [emoji, emoji],
      ['plainword', 'plainword'],
    ];
    const tokenArb = fc.record({
      pair: fc.integer({ min: 0, max: pairs.length - 1 }),
      swap: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(fc.array(tokenArb, { minLength: 3, maxLength: 6 }), { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 10 }),
        (matrix, targetRaw, lenRaw) => {
          const built = matrix.map((row, blockIdx) => {
            const docTokens = ['uniq' + blockIdx + 'x'];
            const quoteTokens = ['uniq' + blockIdx + 'x'];
            for (const choice of row) {
              const pair = pairs[choice.pair % pairs.length];
              docTokens.push(choice.swap ? pair[1] : pair[0]);
              quoteTokens.push(choice.swap ? pair[0] : pair[1]);
            }
            return { docText: docTokens.join(' '), quoteTokens };
          });
          const doc = makeDoc({ texts: built.map((b) => b.docText) });
          const target = targetRaw % built.length;
          const take = 1 + (lenRaw % 4);
          const quote = built[target].quoteTokens.slice(0, take).join(' ');
          const alignment = alignQuoteToDocument(quote, doc);
          expect(alignment.status).toBe('placed');
          expect(alignment.method).toBe('exact');
          expect(alignment.segments).toHaveLength(1);
          expect(alignment.segments[0].block_index).toBe(target);
          const seg = alignment.segments[0];
          expect(normalizeText(doc.blocks[seg.block_index].text.slice(seg.start_offset, seg.end_offset))).toBe(
            seg.normalizedText
          );
          expect(alignment.segments.map((s) => s.normalizedText).join(' ')).toBe(normalizeText(quote));
        }
      ),
      PBT_OPTIONS
    );
  });

  it('performance sanity: 100 highlights against 2000 blocks reuses the prepared context', () => {
    const texts = Array.from(
      { length: 2000 },
      (_, i) => 'Block ' + i + ' alpha bravo charlie delta echo ' + i + ' foxtrot golf.'
    );
    const doc = makeDoc({ texts });
    const highlights: ParsedHighlight[] = Array.from({ length: 100 }, (_, j) => {
      const blockIdx = j * 20;
      return { kind: 'highlight' as const, quote: 'echo ' + blockIdx + ' foxtrot golf' };
    });
    const started = Date.now();
    const result = alignBookHighlights({ title: 'Big Book', highlights }, doc);
    const elapsed = Date.now() - started;
    expect(result.placed).toBe(100);
    expect(elapsed).toBeLessThan(5000);

    const prepared = prepareDocumentForAlignment(doc);
    expect(alignQuoteToDocument(highlights[0].quote ?? '', prepared).status).toBe('placed');
    expect(alignBookHighlights({ title: 'Big Book', highlights: highlights.slice(0, 3) }, prepared).placed).toBe(3);
  });

  it('identifier match with a completely different title is decisive (documented behaviour)', () => {
    const doc = makeDoc({
      title: 'Completely Different Title',
      texts: ['A passage inside the candidate document.'],
      hash: 'decisive-hash',
    });
    const book: ParsedBook = {
      title: 'An Unrelated Imported Title',
      identifiers: { bookId: 'decisive-hash' },
      highlights: [],
    };
    const ranked = rankBookCandidates(book, [doc])[0];
    expect(ranked.identifierMatch).toBe(true);
    expect(ranked.scores.titleScore).toBeLessThan(0.5);
    expect(ranked.confidence).toBeGreaterThanOrEqual(0.8);
    expect(ranked.tier).toBe('high');
  });
});

describe('readingImport PR #3 review regressions', () => {
  const longParagraph = [
    'At dawn the fishing boats slipped past the breakwater while gulls wheeled above the cold grey water.',
    'Marta counted the nets beside the stone harbour wall, humming a tune her grandmother taught her.',
    'Later the market square filled with crates of apples, salted fish, and bundles of wild thyme.',
    'Children chased a red kite down the lane until it caught the wind and climbed above the rooftops.',
    'The baker wiped flour from his brow and handed her a warm loaf wrapped in brown paper.',
    'By noon the tide had turned, leaving shiny pools among the rocks where small crabs scuttled.',
    'An old sailor told stories of distant islands while rain tapped softly against the tavern windows.',
    'When evening came, lanterns glowed along the promenade and music drifted from the open doors.',
    'She wrote a letter to her brother describing the quiet harbour and the kindness of its people.',
    'The moon rose behind the lighthouse, silvering the waves that rolled toward the sleeping shore.',
    'Before bed she listened to the wind in the chimney and thought about the voyage ahead.',
    'Tomorrow the ship would carry her across the sea toward a city she had only seen in dreams.',
    'Even the stray cat on the quay seemed to pause and watch the horizon with a patient gaze.',
  ].join(' ');

  it('aligns a ~1,250-char fuzzy quote with one-word difference quickly and accurately', () => {
    const docParagraph = longParagraph;
    const quote = longParagraph.replace('harbour', 'harbor');
    expect(quote.length).toBeGreaterThan(1100);
    const doc = makeDoc({
      title: 'The Harbour Chronicle',
      texts: ['A short opening paragraph before the passage.', docParagraph, 'A closing paragraph after the passage.'],
    });
    const started = Date.now();
    const alignment = alignQuoteToDocument(quote, doc);
    const elapsed = Date.now() - started;
    expect(alignment.status).toBe('placed');
    expect(alignment.method).toBe('fuzzy');
    expect(alignment.confidence).toBeGreaterThanOrEqual(0.85);
    expect(alignment.segments).toHaveLength(1);
    expect(alignment.segments[0].block_index).toBe(1);
    expect(alignment.segments.map((s) => s.normalizedText).join(' ')).toBe(normalizeText(docParagraph));
    expect(elapsed).toBeLessThan(3000);
  });

  it('long fuzzy quotes stay fast across the five-quote candidate sample', () => {
    const doc = makeDoc({
      title: 'The Harbour Chronicle',
      texts: [longParagraph],
    });
    const quote = longParagraph.replace('grey', 'gray');
    const book: ParsedBook = {
      title: 'The Harbour Chronicle',
      highlights: Array.from({ length: 5 }, () => ({ kind: 'highlight' as const, quote })),
    };
    const started = Date.now();
    const ranked = rankBookCandidates(book, [doc]);
    const elapsed = Date.now() - started;
    expect(ranked[0].scores.quoteScore).toBe(1);
    expect(ranked[0].tier).toBe('high');
    expect(elapsed).toBeLessThan(4000);
  });

  it('does not auto-place source highlights 1 and 3 of a quote that occurs three times in the document', () => {
    const repeated = 'The door opened slowly.';
    const doc = makeDoc({
      texts: [
        repeated,
        'Something entirely different happened here.',
        repeated,
        'Another distinct paragraph follows here.',
        repeated,
      ],
    });
    const book: ParsedBook = {
      title: 'Repeated Book',
      highlights: [
        { kind: 'highlight', quote: repeated, locationStart: 100 },
        { kind: 'highlight', quote: repeated, locationStart: 900 },
      ],
    };
    const result = alignBookHighlights(book, doc);
    expect(result.placed).toBe(0);
    expect(result.needsReview).toBe(2);
    for (const entry of result.entries) {
      expect(entry.alignment.status).toBe('needs_review');
      expect(entry.alignment.segments).toEqual([]);
      expect(entry.alignment.occurrenceCount).toBe(3);
      expect(entry.alignment.alternatives).toHaveLength(3);
    }
  });

  it('does not place duplicate source highlights at confidence 1 when the document has only one occurrence', () => {
    const repeated = 'The door opened slowly.';
    const doc = makeDoc({
      texts: ['A quiet beginning before the passage.', repeated, 'A different ending after it.'],
    });
    const book: ParsedBook = {
      title: 'Repeated Book',
      highlights: [
        { kind: 'highlight', quote: repeated, locationStart: 100 },
        { kind: 'highlight', quote: repeated, locationStart: 200 },
      ],
    };
    const result = alignBookHighlights(book, doc);
    expect(result.placed).toBe(0);
    expect(result.needsReview).toBe(2);
    for (const entry of result.entries) {
      expect(entry.alignment.status).toBe('needs_review');
      expect(entry.alignment.segments).toEqual([]);
      expect(entry.alignment.occurrenceCount).toBe(1);
      expect(entry.alignment.confidence).toBeLessThan(1);
      expect(entry.alignment.alternatives).toHaveLength(1);
    }
    // Direct unique alignment without source-duplicate ambiguity is still exact.
    const unique = alignQuoteToDocument(repeated, doc);
    expect(unique.status).toBe('placed');
    expect(unique.confidence).toBe(1);
  });

  it('marks explicit out-of-range ordinals as needs_review, including for a unique occurrence', () => {
    const repeated = 'The door opened slowly.';
    const twoOccurrences = makeDoc({ texts: [repeated, 'Something different happened here.', repeated] });
    const oneOccurrence = makeDoc({ texts: ['Before text.', repeated, 'After text.'] });

    const badOrdinal = alignQuoteToDocument(repeated, twoOccurrences, { ordinal: 5 });
    expect(badOrdinal.status).toBe('needs_review');
    expect(badOrdinal.method).toBe('exact');
    expect(badOrdinal.segments).toEqual([]);
    expect(badOrdinal.occurrenceCount).toBe(2);
    expect(badOrdinal.reasons).toContain('exact_ordinal_out_of_range');

    const badIndex = alignQuoteToDocument(repeated, twoOccurrences, { occurrenceIndex: -1 });
    expect(badIndex.status).toBe('needs_review');
    expect(badIndex.segments).toEqual([]);

    const uniqueBadOrdinal = alignQuoteToDocument(repeated, oneOccurrence, { ordinal: 2 });
    expect(uniqueBadOrdinal.status).toBe('needs_review');
    expect(uniqueBadOrdinal.segments).toEqual([]);
    expect(uniqueBadOrdinal.occurrenceCount).toBe(1);

    const uniqueBadIndex = alignQuoteToDocument(repeated, oneOccurrence, { occurrenceIndex: 1 });
    expect(uniqueBadIndex.status).toBe('needs_review');
    expect(uniqueBadIndex.segments).toEqual([]);

    const uniqueGoodOrdinal = alignQuoteToDocument(repeated, oneOccurrence, { ordinal: 1 });
    expect(uniqueGoodOrdinal.status).toBe('placed');
    expect(uniqueGoodOrdinal.confidence).toBe(1);

    const book: ParsedBook = {
      title: 'Repeated Book',
      highlights: [
        { kind: 'highlight', quote: repeated },
        { kind: 'highlight', quote: repeated },
      ],
    };
    const explicit = alignBookHighlights(book, twoOccurrences, {
      contextFor: (_h, index) => ({ ordinal: index === 0 ? 1 : 3 }),
    });
    expect(explicit.entries[0].alignment.status).toBe('placed');
    expect(explicit.entries[1].alignment.status).toBe('needs_review');
    expect(explicit.entries[1].alignment.segments).toEqual([]);
  });

  it('reads standard Readwise CSV highlight/sync timestamps and Amazon Book ID aliases', () => {
    const imp = parseReadwiseCsv(READWISE_CSV_STANDARD);
    expect(imp.books).toHaveLength(1);
    const book = imp.books[0];
    expect(book.title).toBe('The Waves');
    expect(book.author).toBe('Virginia Woolf');
    expect(book.sourceKey).toBe('4001');
    expect(book.identifiers).toMatchObject({ bookId: '4001', asin: 'B000FC0SIM' });
    expect(book.highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'I am made and remade continually.',
      externalKey: '301',
      createdAt: '2024-01-02T10:11:12.000Z',
      updatedAt: '2024-01-03T09:00:00.000Z',
      locationStart: 12,
      locationEnd: 14,
      chapter: 'Chapter 1',
      color: 'yellow',
    });
    expectValidImport(imp);

    const noUpdated = parseReadwiseCsv(READWISE_CSV_NO_UPDATED_AT);
    expect(noUpdated.books[0].identifiers).toMatchObject({ bookId: '4001', asin: 'B000FC0SIM' });
    expect(noUpdated.books[0].highlights[0].createdAt).toBeUndefined();
    expect(noUpdated.books[0].highlights[0].updatedAt).toBeUndefined();
    expectValidImport(noUpdated);
  });

  it('keeps real highlights starting with Page/Chapter/Location in container, heading, and bare HTML paths', () => {
    const validQuotes = [
      'Page after page, she returned to the lake.',
      'Chapter and verse, she knew them all by heart.',
      'Location is everything, the agent said.',
      'Page 12 was torn from the journal.',
      'Chapter 3 was her favorite.',
    ];
    const containerHtml = `<html><body><h1>Quote Book</h1>${validQuotes
      .map(
        (q, i) =>
          `<div class="note"><div class="noteHeading">Your Highlight on Location ${10 + i}-11 | Added on Monday, March 4, 2024 9:00:00 AM</div><p>${escapeHtmlText(q)}</p></div>`
      )
      .join('')}</body></html>`;
    const containerImp = parseKindleNotebookHtml(containerHtml);
    expect(containerImp.books[0].highlights.map((h) => h.quote)).toEqual(validQuotes);

    const headingHtml = `<html><body><h1>Quote Book</h1>${validQuotes
      .map(
        (q, i) =>
          `<div>Your Highlight on Location ${20 + i}-21 | Added on Monday, March 4, 2024 9:00:00 AM</div><p>${escapeHtmlText(q)}</p>`
      )
      .join('')}</body></html>`;
    const headingImp = parseKindleNotebookHtml(headingHtml);
    expect(headingImp.books[0].highlights.map((h) => h.quote)).toEqual(validQuotes);

    const bareHtml = `<html><body><h1>Quote Book</h1><h2>Chapter One</h2>${validQuotes
      .map((q) => `<p>${escapeHtmlText(q)}</p>`)
      .join('')}</body></html>`;
    const bareImp = parseKindleNotebookHtml(bareHtml);
    expect(bareImp.books[0].highlights.map((h) => h.quote)).toEqual(validQuotes);
  });

  it('still treats genuine Kindle metadata lines as metadata, not quotes', () => {
    const bareHtml = `<html><body><h1>Metadata Book</h1>
<p>Location 12-14</p>
<p>Page 12</p>
<p>Added on Tuesday, January 2, 2024 10:11:12 AM</p>
<p>Chapter 3</p>
<p>A genuine sentence that should survive as the only quote.</p>
</body></html>`;
    const imp = parseKindleNotebookHtml(bareHtml);
    expect(imp.books[0].highlights.map((h) => h.quote)).toEqual([
      'A genuine sentence that should survive as the only quote.',
    ]);
    // Existing fixture metadata is still parsed as entry metadata.
    const fixture = parseKindleNotebookHtml(KINDLE_HTML_CONTAINER);
    expect(fixture.books[0].highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'It is the journey that matters, not the arrival.',
      locationStart: 140,
      locationEnd: 143,
      page: '12',
    });
  });

  it('allows a retitled edition with matching author and complete quote evidence to reach high confidence', () => {
    const texts = [
      'The harbour lights remained lit through the long winter of that year.',
      'A second paragraph follows here with distinctive wording and images.',
    ];
    const doc = makeDoc({
      title: 'Salt and Ember',
      author: 'Ada Lovelace',
      texts,
      hash: 'retitled-hash',
    });
    const book: ParsedBook = {
      title: 'The Glass Observatory',
      author: 'Ada Lovelace',
      highlights: texts.map((quote) => ({ kind: 'highlight' as const, quote })),
    };
    const ranked = rankBookCandidates(book, [doc])[0];
    expect(ranked.scores.titleScore).toBeLessThan(0.5);
    expect(ranked.scores.authorScore).toBeGreaterThanOrEqual(0.85);
    expect(ranked.scores.quoteScore).toBe(1);
    expect(ranked.confidence).toBeGreaterThanOrEqual(0.8);
    expect(ranked.tier).toBe('high');

    // Partial quote evidence with the same retitled edition stays capped.
    const halfBook: ParsedBook = {
      title: 'The Glass Observatory',
      author: 'Ada Lovelace',
      highlights: [
        { kind: 'highlight', quote: texts[0] },
        { kind: 'highlight', quote: 'This third quote is absent from every local document entirely.' },
      ],
    };
    const half = rankBookCandidates(
      halfBook,
      [makeDoc({ title: 'Salt and Ember', author: 'Ada Lovelace', texts, hash: 'two-hash' })]
    )[0];
    expect(half.scores.titleScore).toBeLessThan(0.5);
    expect(half.scores.quoteScore).toBe(0.5);
    expect(half.confidence).toBeLessThan(0.5);
    expect(half.tier).not.toBe('high');

    const wrongAuthor = rankBookCandidates(
      {
        title: 'The Glass Observatory',
        author: 'Grace Hopper',
        highlights: texts.map((quote) => ({ kind: 'highlight' as const, quote })),
      },
      [doc]
    )[0];
    expect(wrongAuthor.authorMismatch).toBe(true);
    expect(wrongAuthor.confidence).toBeLessThan(0.8);
    expect(wrongAuthor.tier).not.toBe('high');

    const noAuthor = rankBookCandidates(
      {
        title: 'The Glass Observatory',
        highlights: texts.map((quote) => ({ kind: 'highlight' as const, quote })),
      },
      [makeDoc({ title: 'Salt and Ember', texts, hash: 'no-author-hash' })]
    )[0];
    expect(noAuthor.scores.titleScore).toBeLessThan(0.5);
    expect(noAuthor.confidence).toBeLessThan(0.5);
    expect(noAuthor.tier).not.toBe('high');
  });
});