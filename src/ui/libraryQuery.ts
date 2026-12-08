/**
 * Pure search / filter / sort helpers for the library shelf.
 * No React, no storage access beyond the guarded prefs helpers below.
 */

export interface LibraryItem {
  cts_hash: string;
  title: string;
  author?: string | null;
  /** Epoch ms (as stored by StoredDocumentWithProgress) or an ISO string. */
  created_at: number | string;
  progress_updated_at?: number | string | null;
  last_opened_at?: number | null;
}

export type LibrarySort = 'recent' | 'title' | 'author' | 'added' | 'progress';
export type LibraryFilter = 'all' | 'reading' | 'not_started' | 'finished' | 'in_circle';
export type LibraryView = 'grid' | 'list';

export interface LibraryPrefs {
  sort: LibrarySort;
  filter: LibraryFilter;
  view: LibraryView;
}

export interface QueryContext<T> {
  /** Progress percent, 0..100. */
  progressOf: (d: T) => number;
  inCircle: (hash: string) => boolean;
}

const SORTS: readonly LibrarySort[] = ['recent', 'title', 'author', 'added', 'progress'];
const FILTERS: readonly LibraryFilter[] = ['all', 'reading', 'not_started', 'finished', 'in_circle'];
const VIEWS: readonly LibraryView[] = ['grid', 'list'];

export const DEFAULT_LIBRARY_PREFS: LibraryPrefs = {
  sort: 'recent',
  filter: 'all',
  view: 'grid',
};

const PREFS_STORAGE_KEY = 'marge:library-prefs';

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Converts an epoch number or ISO string to epoch ms; unknown values become 0. */
function toMillis(value: number | string | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function recentKey<T extends LibraryItem>(d: T): number {
  return Math.max(
    d.last_opened_at ?? 0,
    toMillis(d.progress_updated_at),
    toMillis(d.created_at)
  );
}

function titleKey(title: string): string {
  return normalizeSearch(title).replace(/^(the|a|an)\s+/, '');
}

function authorOf(d: LibraryItem): string {
  return normalizeSearch(d.author ?? '');
}

export function normalizeSearch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchDoc<T extends LibraryItem>(d: T, query: string): boolean {
  const tokens = normalizeSearch(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = `${normalizeSearch(d.title)} ${authorOf(d)}`;
  return tokens.every((token) => haystack.includes(token));
}

export function filterDocs<T extends LibraryItem>(
  docs: T[],
  filter: LibraryFilter,
  ctx: QueryContext<T>
): T[] {
  switch (filter) {
    case 'all':
      return docs.slice();
    case 'reading':
      return docs.filter((d) => {
        const p = ctx.progressOf(d);
        return p > 0 && p < 100;
      });
    case 'not_started':
      return docs.filter((d) => ctx.progressOf(d) <= 0);
    case 'finished':
      return docs.filter((d) => ctx.progressOf(d) >= 100);
    case 'in_circle':
      return docs.filter((d) => ctx.inCircle(d.cts_hash));
  }
}

function compareHash(a: LibraryItem, b: LibraryItem): number {
  return a.cts_hash < b.cts_hash ? -1 : a.cts_hash > b.cts_hash ? 1 : 0;
}

export function sortDocs<T extends LibraryItem>(
  docs: T[],
  sort: LibrarySort,
  ctx: QueryContext<T>
): T[] {
  const byRecent = (a: T, b: T) => recentKey(b) - recentKey(a);

  const comparator = (a: T, b: T): number => {
    switch (sort) {
      case 'recent':
        return byRecent(a, b) || compareHash(a, b);
      case 'title':
        return (
          collator.compare(titleKey(a.title), titleKey(b.title)) || compareHash(a, b)
        );
      case 'author': {
        const aAuthor = authorOf(a);
        const bAuthor = authorOf(b);
        if (aAuthor && !bAuthor) return -1;
        if (!aAuthor && bAuthor) return 1;
        return (
          collator.compare(aAuthor, bAuthor) ||
          collator.compare(titleKey(a.title), titleKey(b.title)) ||
          compareHash(a, b)
        );
      }
      case 'added':
        return toMillis(b.created_at) - toMillis(a.created_at) || compareHash(a, b);
      case 'progress':
        return (
          ctx.progressOf(b) - ctx.progressOf(a) || byRecent(a, b) || compareHash(a, b)
        );
    }
  };

  return docs.slice().sort(comparator);
}

export function queryLibrary<T extends LibraryItem>(
  docs: T[],
  opts: { search: string; sort: LibrarySort; filter: LibraryFilter },
  ctx: QueryContext<T>
): T[] {
  const searched = docs.filter((d) => matchDoc(d, opts.search));
  const filtered = filterDocs(searched, opts.filter, ctx);
  return sortDocs(filtered, opts.sort, ctx);
}

export function loadLibraryPrefs(): LibraryPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LIBRARY_PREFS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_LIBRARY_PREFS };
    const record = parsed as Record<string, unknown>;
    return {
      sort: SORTS.includes(record.sort as LibrarySort)
        ? (record.sort as LibrarySort)
        : DEFAULT_LIBRARY_PREFS.sort,
      filter: FILTERS.includes(record.filter as LibraryFilter)
        ? (record.filter as LibraryFilter)
        : DEFAULT_LIBRARY_PREFS.filter,
      view: VIEWS.includes(record.view as LibraryView)
        ? (record.view as LibraryView)
        : DEFAULT_LIBRARY_PREFS.view,
    };
  } catch {
    return { ...DEFAULT_LIBRARY_PREFS };
  }
}

export function saveLibraryPrefs(p: LibraryPrefs): void {
  try {
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({ sort: p.sort, filter: p.filter, view: p.view })
    );
  } catch {
    // Ignore storage errors (private mode, quota, unavailable storage)
  }
}
