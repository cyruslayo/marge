import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import { normalizeText } from '../textNormalize';
import type { CanonicalBlock, CanonicalDocument } from '../types';
import {
  ADAPTER_CAPABILITIES,
  alignBookHighlights,
  cleanImportedText,
  dedupeKey,
  parseReadwiseCsv,
} from '../readingImport';
import {
  mapReadwiseApiToParsedImport,
  parseReadwiseApiBook,
  parseReadwiseApiHighlight,
} from './index';

function makeDoc(texts: string[]): CanonicalDocument {
  const blocks: CanonicalBlock[] = texts.map((text, i) => ({
    block_index: i,
    text,
    normalized_text: normalizeText(text),
    chapter_index: 0,
  }));
  return {
    cts_hash: 'hash-readwise-api-test',
    shingle_signature: [],
    title: 'A Book',
    total_blocks: blocks.length,
    blocks,
  };
}

const KINDLE_BOOK = {
  id: 101,
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  category: 'books',
  source: 'kindle',
  asin: 'B000EXAMPLE1',
  isbn13: '9780441478125',
  updated_at: '2024-03-02T10:00:00.000Z',
};

describe('readwiseApi mapping: examples', () => {
  it('maps a Kindle book: quotes, notes, locations, chapters, colours, ASIN', () => {
    const parsed = mapReadwiseApiToParsedImport(
      [KINDLE_BOOK],
      [
        {
          id: 9002,
          text: 'The king was pregnant.',
          note: 'ironic',
          location: 210,
          location_start: 200,
          location_end: 210,
          location_type: 'location',
          highlighted_at: '2024-01-03T09:00:00.000Z',
          updated_at: '2024-03-01T09:00:00.000Z',
          color: 'Yellow',
          chapter: 'Chapter 5',
          book_id: 101,
          is_favorite: true,
        },
        {
          id: 9001,
          text: 'Light is the left hand of darkness.',
          note: '',
          location: '100-110',
          location_type: 'location',
          highlighted_at: '2024-01-02T09:00:00.000Z',
          updated_at: '2024-03-01T08:00:00.000Z',
          color: 'blue',
          book_id: 101,
        },
        {
          id: 9003,
          text: '  ',
          note: 'a note without a highlight',
          location_start: 150,
          highlighted_at: '2024-01-04T09:00:00.000Z',
          color: 'pink',
          chapter: 'Chapter 3',
          book_id: 101,
        },
      ]
    );
    expect(parsed.sourceKind).toBe('readwise-csv');
    expect(parsed.capabilities).toMatchObject({ hasExternalIds: true, hasLocation: true });
    expect(parsed.capabilities).toBe(ADAPTER_CAPABILITIES['readwise-csv']);
    expect(parsed.books).toHaveLength(1);
    const book = parsed.books[0];
    expect(book.title).toBe('The Left Hand of Darkness');
    expect(book.author).toBe('Ursula K. Le Guin');
    expect(book.sourceKey).toBe('101');
    expect(book.identifiers).toEqual({
      asin: 'B000EXAMPLE1',
      isbn: '9780441478125',
      bookId: '101',
    });
    // Sorted by location: 100, 150 (note-only), 200.
    expect(book.highlights.map((h) => h.externalKey)).toEqual(['9001', '9003', '9002']);
    expect(book.highlights[0]).toMatchObject({
      kind: 'highlight',
      quote: 'Light is the left hand of darkness.',
      location: '100-110',
      locationStart: 100,
      locationEnd: 110,
      color: 'blue',
      createdAt: '2024-01-02T09:00:00.000Z',
      updatedAt: '2024-03-01T08:00:00.000Z',
    });
    expect(book.highlights[1]).toMatchObject({
      kind: 'note',
      note: 'a note without a highlight',
      locationStart: 150,
    });
    expect(book.highlights[1].quote).toBeUndefined();
    expect(book.highlights[2]).toMatchObject({
      kind: 'highlight',
      quote: 'The king was pregnant.',
      note: 'ironic',
      locationStart: 200,
      locationEnd: 210,
      chapter: 'Chapter 5',
      color: 'yellow',
    });
  });

  it('produces the same dedupeKey as a Readwise CSV record with the same id', () => {
    const api = mapReadwiseApiToParsedImport(
      [{ id: 101, title: 'Some Book', author: 'Some Author', category: 'books' }],
      [{ id: 9001, text: 'A memorable line', note: 'n', location: 12, book_id: 101 }]
    );
    const csv = parseReadwiseCsv(
      [
        'Highlight ID,Book ID,Title,Author,Highlight,Note,Location,Color,Highlight Date',
        '9001,101,Some Book,Some Author,A memorable line,n,12,yellow,2024-01-02',
      ].join('\n')
    );
    const apiHighlight = api.books[0].highlights[0];
    const csvHighlight = csv.books[0].highlights[0];
    expect(csvHighlight.externalKey).toBe('9001');
    expect(dedupeKey(api.sourceKind, apiHighlight)).toBe('readwise-csv:9001');
    expect(dedupeKey(api.sourceKind, apiHighlight)).toBe(dedupeKey(csv.sourceKind, csvHighlight));
    expect(apiHighlight.externalKey).toBe(csvHighlight.externalKey);
  });

  it('skips discarded, deleted and empty highlights', () => {
    const parsed = mapReadwiseApiToParsedImport(
      [{ id: 1, title: 'T', category: 'books' }],
      [
        { id: 1, text: 'kept', book_id: 1 },
        { id: 2, text: 'discarded passage', is_discard: true, book_id: 1 },
        { id: 3, text: 'deleted passage', is_deleted: true, book_id: 1 },
        { id: 4, text: '   ', note: '', book_id: 1 },
        { id: 5, note: 'note only kept', book_id: 1 },
        null,
        42,
        'junk',
        {},
      ]
    );
    expect(parsed.books).toHaveLength(1);
    expect(parsed.books[0].highlights.map((h) => h.externalKey)).toEqual(['1', '5']);
    expect(parseReadwiseApiHighlight({ id: 9, text: 'x', is_discard: true })).toBeNull();
    expect(parseReadwiseApiHighlight({ id: 9, text: ' ' })).toBeNull();
    expect(parseReadwiseApiHighlight(null)).toBeNull();
  });

  it('ignores article-category books and their highlights', () => {
    const parsed = mapReadwiseApiToParsedImport(
      [
        { id: 101, title: 'Real Book', category: 'books' },
        { id: 202, title: 'An Article', category: 'articles' },
        { id: 303, title: 'A Tweet Thread', category: 'tweets' },
      ],
      [
        { id: 1, text: 'book passage', book_id: 101 },
        { id: 2, text: 'article passage', book_id: 202 },
        { id: 3, text: 'tweet passage', book_id: 303 },
      ]
    );
    expect(parsed.books.map((b) => b.title)).toEqual(['Real Book']);
    expect(parsed.books[0].highlights.map((h) => h.quote)).toEqual(['book passage']);
    expect(parseReadwiseApiBook({ id: 202, title: 'An Article', category: 'articles' })).toBeNull();
    expect(parseReadwiseApiBook({ id: 5, title: 'No Category' })).toMatchObject({ title: 'No Category' });
  });

  it('keeps orphan highlights in Untitled placeholder books keyed by book id', () => {
    const parsed = mapReadwiseApiToParsedImport([], [
      { id: 10, text: 'orphan one', book_id: 999 },
      { id: 11, text: 'orphan two same book', book_id: 999 },
      { id: 12, text: 'no book reference at all' },
    ]);
    // Deterministic: Untitled+999 sorts before bare Untitled (sourceKey present first by id compare with missing last? author/title equal, sourceKey compare: '999' vs undefined -> present sorts first).
    expect(parsed.books).toHaveLength(2);
    const withKey = parsed.books.find((b) => b.sourceKey === '999');
    expect(withKey).toBeDefined();
    expect(withKey?.title).toBe('Untitled');
    expect(withKey?.identifiers).toEqual({ bookId: '999' });
    expect(withKey?.highlights.map((h) => h.quote)).toEqual(['orphan one', 'orphan two same book']);
    const bare = parsed.books.find((b) => b.sourceKey === undefined);
    expect(bare?.highlights.map((h) => h.quote)).toEqual(['no book reference at all']);
  });

  it('handles missing/malformed inputs without throwing', () => {
    for (const [books, highlights] of [
      [null, undefined],
      [undefined, null],
      [{}, {}],
      [[null, 42, 'x', []], [{}, null, []]],
      ['books', 'highlights'],
    ] as const) {
      const parsed = mapReadwiseApiToParsedImport(books, highlights);
      expect(parsed.sourceKind).toBe('readwise-csv');
      expect(parsed.books).toEqual([]);
    }
    // Page envelopes are accepted too.
    const enveloped = mapReadwiseApiToParsedImport(
      { count: 1, next: null, previous: null, results: [{ id: 7, title: 'Env Book', category: 'books' }] },
      { results: [{ id: 70, text: 'enveloped passage', book_id: 7 }] }
    );
    expect(enveloped.books[0].title).toBe('Env Book');
    expect(enveloped.books[0].highlights[0].quote).toBe('enveloped passage');
  });

  it('dedupes duplicate highlight ids deterministically (newest wins)', () => {
    const older = { id: 5, text: 'old text', book_id: 1, updated_at: '2024-01-01T00:00:00.000Z' };
    const newer = {
      id: 5,
      text: 'new text',
      note: 'edited',
      book_id: 1,
      updated_at: '2024-02-01T00:00:00.000Z',
    };
    const a = mapReadwiseApiToParsedImport([{ id: 1, title: 'T' }], [older, newer]);
    const b = mapReadwiseApiToParsedImport([{ id: 1, title: 'T' }], [newer, older]);
    expect(a).toEqual(b);
    expect(a.books[0].highlights).toHaveLength(1);
    expect(a.books[0].highlights[0]).toMatchObject({ quote: 'new text', note: 'edited' });
  });

  it('assigns ordinals for repeated quotes and aligns with alignBookHighlights', () => {
    const repeated = 'The door opened slowly.';
    const bookId = 55;
    const parsed = mapReadwiseApiToParsedImport(
      [{ id: bookId, title: 'Repeated Book', category: 'books' }],
      [
        { id: 2, text: repeated, location_start: 900, book_id: bookId },
        { id: 1, text: repeated, location_start: 100, book_id: bookId },
        { id: 3, text: 'A unique sentence here.', location_start: 500, book_id: bookId },
      ]
    );
    const book = parsed.books[0];
    expect(book.highlights.map((h) => h.externalKey)).toEqual(['1', '3', '2']);
    expect(book.highlights.map((h) => h.ordinal)).toEqual([1, undefined, 2]);

    const doc = makeDoc([repeated, 'A unique sentence here.', repeated]);
    const result = alignBookHighlights(book, doc);
    expect(result.placed).toBe(3);
    expect(result.entries[0].alignment.segments[0]?.block_index).toBe(0);
    expect(result.entries[2].alignment.segments[0]?.block_index).toBe(2);
  });

  it('parse helpers tolerate page locations and string locations', () => {
    expect(
      parseReadwiseApiHighlight({ id: '77', text: 'paged', location: 12, location_type: 'page' })
    ).toMatchObject({ externalKey: '77', page: '12', locationStart: 12 });
    expect(parseReadwiseApiHighlight({ text: 'x', location: 'Location 300-305' })).toMatchObject({
      location: 'Location 300-305',
      locationStart: 300,
      locationEnd: 305,
    });
    expect(
      parseReadwiseApiBook({ id: 3, title: 'Kindle Only', category: 'books', asin: 'B0X' })
    ).toMatchObject({ title: 'Kindle Only', sourceKey: '3', identifiers: { asin: 'B0X', bookId: '3' } });
  });
});

// ---------------------------------------------------------------------------
// Property-based tests
// ---------------------------------------------------------------------------

const wordArb = fc.stringOf(fc.constantFrom(...'abcdefghijklmnoprstuvwxz'.split('')), {
  minLength: 3,
  maxLength: 8,
});
const phraseArb = fc.array(wordArb, { minLength: 1, maxLength: 6 }).map((w) => w.join(' '));

const highlightSpecArb = fc.record({
  text: fc.option(phraseArb, { nil: undefined }),
  note: fc.option(phraseArb, { nil: undefined }),
  locationStart: fc.option(fc.integer({ min: 0, max: 5000 }), { nil: undefined }),
  color: fc.option(fc.constantFrom('yellow', 'blue', 'pink', 'orange'), { nil: undefined }),
  discard: fc.boolean(),
  highlightedAt: fc.option(
    fc.date({ min: new Date('2020-01-01T00:00:00Z'), max: new Date('2025-01-01T00:00:00Z') }).map((d) => d.toISOString()),
    { nil: undefined }
  ),
});

const bookSpecArb = fc.record({
  title: phraseArb,
  author: fc.option(phraseArb, { nil: undefined }),
  asin: fc.option(fc.stringOf(fc.constantFrom(...'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789'.split('')), { minLength: 10, maxLength: 10 }), { nil: undefined }),
  highlights: fc.array(highlightSpecArb, { maxLength: 8 }),
});

describe('readwiseApi mapping: PBT', () => {
  it('PBT: no loss of kept quotes/notes/ids, ordinals sane, reverse-invariant', () => {
    fc.assert(
      fc.property(fc.array(bookSpecArb, { maxLength: 4 }), (bookSpecs) => {
        const books = bookSpecs.map((spec, bi) => ({
          id: 1000 + bi,
          title: spec.title,
          ...(spec.author !== undefined ? { author: spec.author } : {}),
          ...(spec.asin !== undefined ? { asin: spec.asin } : {}),
          category: 'books',
        }));
        const highlights: Record<string, unknown>[] = [];
        const expected = new Map<string, { quote?: string; note?: string }>();
        let nextId = 1;
        bookSpecs.forEach((spec, bi) => {
          spec.highlights.forEach((h) => {
            const id = nextId++;
            let text = h.text;
            let note = h.note;
            if (!text && !note) text = `fallback ${id}`;
            highlights.push({
              id,
              text,
              note,
              ...(h.locationStart !== undefined ? { location_start: h.locationStart } : {}),
              ...(h.color !== undefined ? { color: h.color } : {}),
              ...(h.highlightedAt !== undefined ? { highlighted_at: h.highlightedAt } : {}),
              is_discard: h.discard,
              book_id: 1000 + bi,
            });
            if (!h.discard) {
              expected.set(String(id), {
                quote: text ? cleanImportedText(text) : undefined,
                note: note ? cleanImportedText(note) : undefined,
              });
            }
          });
        });

        const parsed = mapReadwiseApiToParsedImport(books, highlights);

        // Capability/source contract.
        expect(parsed.sourceKind).toBe('readwise-csv');
        // No kept id lost, no duplicates, texts preserved.
        const seen = new Map<string, (typeof expected extends Map<string, infer V> ? V : never)>();
        for (const book of parsed.books) {
          expect(typeof book.title).toBe('string');
          const keysInBook = book.highlights.map((h) => dedupeKey(parsed.sourceKind, h));
          expect(new Set(keysInBook).size).toBe(keysInBook.length);
          for (const h of book.highlights) {
            expect(['highlight', 'note', 'bookmark']).toContain(h.kind);
            if (h.externalKey) {
              expect(seen.has(h.externalKey)).toBe(false);
              seen.set(h.externalKey, { quote: h.quote, note: h.note });
            }
          }
        }
        expect(new Set(seen.keys())).toEqual(new Set(expected.keys()));
        for (const [id, want] of expected) {
          const got = seen.get(id) as { quote?: string; note?: string };
          if (want.quote) expect(got.quote).toBe(want.quote);
          if (want.note) expect(got.note).toBe(want.note);
        }

        // Deterministic and input-order independent.
        const reversed = mapReadwiseApiToParsedImport([...books].reverse(), [...highlights].reverse());
        expect(reversed).toEqual(parsed);
      }),
      PBT_OPTIONS
    );
  });

  it('PBT: arbitrary malformed JSON shapes never throw and stay valid', () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (books, highlights) => {
        let parsed!: ReturnType<typeof mapReadwiseApiToParsedImport>;
        expect(() => {
          parsed = mapReadwiseApiToParsedImport(books, highlights);
        }).not.toThrow();
        expect(parsed.sourceKind).toBe('readwise-csv');
        expect(Array.isArray(parsed.books)).toBe(true);
        for (const book of parsed.books) {
          expect(typeof book.title).toBe('string');
          for (const h of book.highlights) {
            expect(['highlight', 'note', 'bookmark']).toContain(h.kind);
            if (h.quote && h.quote.trim() === '') throw new Error('empty quote survived');
            if (h.kind !== 'bookmark') {
              expect(Boolean((h.quote && h.quote.trim()) || (h.note && h.note.trim()))).toBe(true);
            }
          }
        }
        expect(() => parseReadwiseApiHighlight(books)).not.toThrow();
        expect(() => parseReadwiseApiBook(highlights)).not.toThrow();
      }),
      PBT_OPTIONS
    );
  });
});