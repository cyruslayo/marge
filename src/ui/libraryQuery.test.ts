// @vitest-environment happy-dom
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LIBRARY_PREFS,
  filterDocs,
  loadLibraryPrefs,
  matchDoc,
  normalizeSearch,
  queryLibrary,
  saveLibraryPrefs,
  sortDocs,
  type LibraryItem,
  type QueryContext,
} from './libraryQuery';

interface Doc extends LibraryItem {
  progress: number;
  circle: boolean;
}

function doc(partial: Partial<Doc> & { cts_hash: string; title: string }): Doc {
  return {
    author: null,
    created_at: 1000,
    progress_updated_at: null,
    last_opened_at: undefined,
    progress: 0,
    circle: false,
    ...partial,
  };
}

const ctx: QueryContext<Doc> = {
  progressOf: (d) => d.progress,
  inCircle: (hash) => SHELF.some((d) => d.cts_hash === hash && d.circle),
};

const SHELF: Doc[] = [
  doc({ cts_hash: 'a', title: 'Les Misérables', author: 'Victor Hugo', created_at: 100, progress: 0 }),
  doc({ cts_hash: 'b', title: 'The Hobbit', author: 'J.R.R. Tolkien', created_at: 300, progress: 50, circle: true }),
  doc({ cts_hash: 'c', title: 'Emma', author: 'Jane Austen', created_at: 200, progress: 100 }),
  doc({ cts_hash: 'd', title: 'A Tale of Two Cities', author: null, created_at: 400, progress: 0 }),
  doc({ cts_hash: 'e', title: 'Track 10', author: 'Zed', created_at: 500, progress: 30 }),
  doc({ cts_hash: 'f', title: 'Track 2', author: 'Anna', created_at: 50, progress: 100 }),
];

const titles = (docs: Doc[]) => docs.map((d) => d.title);

describe('normalizeSearch', () => {
  it('lowercases, strips diacritics, collapses and trims whitespace', () => {
    expect(normalizeSearch('  Les   Misérables ')).toBe('les miserables');
  });
});

describe('matchDoc', () => {
  it('is diacritic-insensitive', () => {
    expect(matchDoc(SHELF[0], 'miserables')).toBe(true);
    expect(matchDoc(SHELF[0], 'MISÉRABLES')).toBe(true);
  });

  it('requires every token to match across title and author', () => {
    expect(matchDoc(SHELF[0], 'hugo miserables')).toBe(true);
    expect(matchDoc(SHELF[0], 'hugo austen')).toBe(false);
    expect(matchDoc(SHELF[1], 'tolkien hobbit')).toBe(true);
  });

  it('matches everything for an empty query', () => {
    expect(matchDoc(SHELF[0], '   ')).toBe(true);
  });
});

describe('filterDocs', () => {
  it('all keeps every doc', () => {
    expect(filterDocs(SHELF, 'all', ctx)).toHaveLength(SHELF.length);
  });

  it('reading: 0 < progress < 100', () => {
    expect(titles(filterDocs(SHELF, 'reading', ctx))).toEqual(['The Hobbit', 'Track 10']);
  });

  it('not_started: progress <= 0', () => {
    expect(titles(filterDocs(SHELF, 'not_started', ctx))).toEqual([
      'Les Misérables',
      'A Tale of Two Cities',
    ]);
  });

  it('finished: progress >= 100', () => {
    expect(titles(filterDocs(SHELF, 'finished', ctx))).toEqual(['Emma', 'Track 2']);
  });

  it('in_circle uses ctx.inCircle', () => {
    expect(titles(filterDocs(SHELF, 'in_circle', ctx))).toEqual(['The Hobbit']);
  });
});

describe('sortDocs', () => {
  it('recent: newest activity first, using the max of the timestamps', () => {
    const docs = [
      doc({ cts_hash: 'x', title: 'X', created_at: 100, progress_updated_at: 900 }),
      doc({ cts_hash: 'y', title: 'Y', created_at: 800, progress_updated_at: null }),
      doc({ cts_hash: 'z', title: 'Z', created_at: 100, last_opened_at: 950 }),
    ];
    expect(sortDocs(docs, 'recent', ctx).map((d) => d.cts_hash)).toEqual(['z', 'x', 'y']);
  });

  it('title: ignores leading The/A/An and compares numerically', () => {
    expect(titles(sortDocs(SHELF, 'title', ctx))).toEqual([
      'Emma',
      'The Hobbit',
      'Les Misérables',
      'A Tale of Two Cities',
      'Track 2',
      'Track 10',
    ]);
  });

  it('author: missing authors last, then by title', () => {
    expect(titles(sortDocs(SHELF, 'author', ctx))).toEqual([
      'Track 2',
      'The Hobbit',
      'Emma',
      'Les Misérables',
      'Track 10',
      'A Tale of Two Cities',
    ]);
  });

  it('added: created_at descending', () => {
    expect(titles(sortDocs(SHELF, 'added', ctx))).toEqual([
      'Track 10',
      'A Tale of Two Cities',
      'The Hobbit',
      'Emma',
      'Les Misérables',
      'Track 2',
    ]);
  });

  it('progress: progress descending, ties by recency', () => {
    const sorted = titles(sortDocs(SHELF, 'progress', ctx));
    expect(sorted.slice(0, 2)).toEqual(['Emma', 'Track 2']);
    expect(sorted.slice(2, 3)).toEqual(['The Hobbit']);
  });

  it('breaks ties by cts_hash deterministically', () => {
    const docs = [
      doc({ cts_hash: 'q', title: 'Same', created_at: 1 }),
      doc({ cts_hash: 'p', title: 'Same', created_at: 1 }),
    ];
    expect(sortDocs(docs, 'title', ctx).map((d) => d.cts_hash)).toEqual(['p', 'q']);
  });

  it('accepts ISO string timestamps', () => {
    const docs = [
      doc({ cts_hash: 'old', title: 'Old', created_at: '2020-01-01T00:00:00Z' }),
      doc({ cts_hash: 'new', title: 'New', created_at: '2024-06-01T00:00:00Z' }),
    ];
    expect(sortDocs(docs, 'added', ctx).map((d) => d.cts_hash)).toEqual(['new', 'old']);
  });

  it('does not mutate the input array', () => {
    const input = [...SHELF];
    sortDocs(input, 'title', ctx);
    expect(input).toEqual(SHELF);
  });
});

describe('queryLibrary', () => {
  it('combines search, filter and sort', () => {
    const result = queryLibrary(
      SHELF,
      { search: 'track', sort: 'title', filter: 'all' },
      ctx
    );
    expect(titles(result)).toEqual(['Track 2', 'Track 10']);
    const none = queryLibrary(SHELF, { search: 'track', sort: 'title', filter: 'finished' }, ctx);
    expect(titles(none)).toEqual(['Track 2']);
  });
});

describe('library prefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns defaults when nothing is stored', () => {
    expect(loadLibraryPrefs()).toEqual(DEFAULT_LIBRARY_PREFS);
  });

  it('round-trips saved prefs', () => {
    const prefs = { sort: 'progress', filter: 'reading', view: 'list' } as const;
    saveLibraryPrefs({ ...prefs });
    expect(loadLibraryPrefs()).toEqual(prefs);
  });

  it('falls back to defaults for corrupted JSON', () => {
    window.localStorage.setItem('marge:library-prefs', '{not json');
    expect(loadLibraryPrefs()).toEqual(DEFAULT_LIBRARY_PREFS);
  });

  it('validates each field independently', () => {
    window.localStorage.setItem(
      'marge:library-prefs',
      JSON.stringify({ sort: 'bogus', filter: 'finished', view: 42 })
    );
    expect(loadLibraryPrefs()).toEqual({
      sort: DEFAULT_LIBRARY_PREFS.sort,
      filter: 'finished',
      view: DEFAULT_LIBRARY_PREFS.view,
    });
  });

  it('falls back to defaults when the stored value is not an object', () => {
    window.localStorage.setItem('marge:library-prefs', '"hello"');
    expect(loadLibraryPrefs()).toEqual(DEFAULT_LIBRARY_PREFS);
    window.localStorage.setItem('marge:library-prefs', 'null');
    expect(loadLibraryPrefs()).toEqual(DEFAULT_LIBRARY_PREFS);
  });

  it('saveLibraryPrefs never throws', () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error('quota');
    };
    try {
      expect(() => saveLibraryPrefs(DEFAULT_LIBRARY_PREFS)).not.toThrow();
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});

const docArb = fc.record({
  cts_hash: fc.uuid(),
  title: fc.string({ maxLength: 30 }),
  author: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
  created_at: fc.integer({ min: 0, max: 2_000_000_000_000 }),
  progress_updated_at: fc.option(fc.integer({ min: 0, max: 2_000_000_000_000 }), { nil: null }),
  last_opened_at: fc.option(fc.integer({ min: 0, max: 2_000_000_000_000 }), { nil: undefined }),
  progress: fc.integer({ min: 0, max: 100 }),
  circle: fc.boolean(),
});

const sortArb = fc.constantFrom<'recent' | 'title' | 'author' | 'added' | 'progress'>(
  'recent',
  'title',
  'author',
  'added',
  'progress'
);
const filterArb = fc.constantFrom<'all' | 'reading' | 'not_started' | 'finished' | 'in_circle'>(
  'all',
  'reading',
  'not_started',
  'finished',
  'in_circle'
);

describe('properties', () => {
  // Unique hashes keep the comparator a total order, so permutation checks are exact.
  const uniqueDocsArb = fc.uniqueArray(docArb, { selector: (d) => d.cts_hash, maxLength: 25 });

  it('sortDocs output is a permutation of the input', () => {
    fc.assert(
      fc.property(uniqueDocsArb, sortArb, (docs, sort) => {
        const out = sortDocs(docs, sort, ctx);
        expect(out.length).toBe(docs.length);
        expect([...out].map((d) => d.cts_hash).sort()).toEqual(
          [...docs].map((d) => d.cts_hash).sort()
        );
      })
    );
  });

  it('sorting is idempotent', () => {
    fc.assert(
      fc.property(uniqueDocsArb, sortArb, (docs, sort) => {
        const once = sortDocs(docs, sort, ctx);
        const twice = sortDocs(once, sort, ctx);
        expect(twice.map((d) => d.cts_hash)).toEqual(once.map((d) => d.cts_hash));
      })
    );
  });

  it('filterDocs result is a subset of the input', () => {
    fc.assert(
      fc.property(uniqueDocsArb, filterArb, (docs, filter) => {
        const out = filterDocs(docs, filter, ctx);
        const inputHashes = new Set(docs.map((d) => d.cts_hash));
        for (const d of out) {
          expect(inputHashes.has(d.cts_hash)).toBe(true);
        }
        expect(out.length).toBeLessThanOrEqual(docs.length);
      })
    );
  });
});
