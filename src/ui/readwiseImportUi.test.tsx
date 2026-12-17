// @vitest-environment happy-dom
/** ImportReadingSheet Readwise account refresh: consent, cursor contract, re-homing. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_CAPABILITIES, type ParsedImport } from '../core/readingImport';
import type { CanonicalDocument } from '../core/types';
import type {
  CommitReadingImportInput,
  StoredDocumentWithProgress,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import { ReadwiseAuthError, READWISE_DEFAULT_BASE_URL, type ReadwiseCursorState } from '../workers/readwiseClient';
import { ImportReadingSheet } from './ImportReadingSheet';
import {
  findExistingRecordForUntitledPlaceholder,
  prepareReadingImport,
  rehomeUntitledReadwisePlaceholders,
} from './readingImportFlow';
import {
  READWISE_TOKEN_SESSION_STORAGE_KEY,
  getStoredReadwiseCursor,
  resetReadwiseUiStoreMemoryForTests,
  saveStoredReadwiseCursor,
  saveStoredReadwiseToken,
} from './readwiseUiStore';

type RefreshOptionsArg = {
  cursor?: ReadwiseCursorState | null;
  full?: boolean;
  onPage?: (info: { endpoint: string }) => void;
};

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  records: [] as StoredReadingRecord[],
  clientOptions: [] as Array<Record<string, unknown>>,
  refreshCalls: [] as RefreshOptionsArg[],
  refreshImpl: null as null | ((opts: RefreshOptionsArg) => Promise<unknown>),
  commits: [] as CommitReadingImportInput[],
  disconnects: 0,
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

vi.mock('../workers/readwiseClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workers/readwiseClient')>();
  return {
    ...actual,
    createReadwiseClient: (options: Record<string, unknown>) => {
      backend.clientOptions.push(options);
      return {
        disconnect: () => {
          backend.disconnects++;
        },
        isConfigured: () => typeof options.token === 'string' && options.token.trim() !== '',
        fetchAllPages: async () => [],
        refresh: async (opts: RefreshOptionsArg) => {
          backend.refreshCalls.push(opts);
          if (!backend.refreshImpl) throw new Error('no refresh impl');
          return backend.refreshImpl(opts);
        },
      };
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = 'secret-token-123';
const PREV_CURSOR: ReadwiseCursorState = { updatedAfter: '2024-01-15T10:00:00.000Z', version: 1 };
const NEXT_CURSOR: ReadwiseCursorState = { updatedAfter: '2024-05-01T12:30:00.000Z', version: 1 };
const FULL_CURSOR: ReadwiseCursorState = {
  updatedAfter: '2024-06-01T00:00:00.000Z',
  lastFullSyncAt: 1717200000000,
  version: 1,
};

const CANON: CanonicalDocument = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  author: 'Frank Herbert',
  shingle_signature: [],
  total_blocks: 3,
  blocks: [
    { block_index: 0, text: 'Chapter One begins here.', normalized_text: 'chapter one begins here.', chapter_index: 0 },
    {
      block_index: 1,
      text: 'I must not fear. Fear is the mind-killer. It is a journey.',
      normalized_text: 'i must not fear. fear is the mind-killer. it is a journey.',
      chapter_index: 0,
    },
    {
      block_index: 2,
      text: 'Fear is the little-death that brings total obliteration in the end.',
      normalized_text: 'fear is the little-death that brings total obliteration in the end.',
      chapter_index: 0,
    },
  ],
  chapters: [{ chapter_index: 0, title: 'Chapter One', start_block: 0 }],
} as CanonicalDocument;

const DOC: StoredDocumentWithProgress = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  opfs_cts_path: '/docs/doc-dune.cts.json',
  total_blocks: 3,
  shingle_signature: [],
  created_at: 1000,
  high_water_block: 0,
  high_water_offset: 0,
  progress_updated_at: 1000,
  author: 'Frank Herbert',
  language: 'en',
  cover_asset_id: null,
  progress_pct: null,
  finished_at: null,
  last_opened_at: null,
};

function parsedWith(books: ParsedImport['books']): ParsedImport {
  return { sourceKind: 'readwise-csv', books, capabilities: ADAPTER_CAPABILITIES['readwise-csv'] };
}

function duneBook() {
  return {
    title: 'Dune',
    author: 'Frank Herbert',
    sourceKey: '1001',
    identifiers: { bookId: '1001', asin: 'B000DUNE0001' },
    highlights: [
      { kind: 'highlight' as const, externalKey: 'h1', quote: 'I must not fear. Fear is the mind-killer.', locationStart: 88, createdAt: '2024-03-04T09:00:00.000Z' },
      { kind: 'highlight' as const, externalKey: 'h2', quote: 'Fear is the little-death that brings total obliteration', locationStart: 91, createdAt: '2024-03-04T09:01:00.000Z' },
    ],
  };
}

function untitledBook(sourceKey = '2002', quote = 'I must not fear. Fear is the mind-killer.') {
  return {
    title: 'Untitled',
    sourceKey,
    identifiers: { bookId: sourceKey },
    highlights: [
      { kind: 'highlight' as const, externalKey: 'h9', quote, locationStart: 88, createdAt: '2024-03-04T10:00:00.000Z' },
    ],
  };
}

function refreshResult(parsed: ParsedImport, nextCursor: ReadwiseCursorState = NEXT_CURSOR, full = false) {
  return {
    parsed,
    nextCursor,
    proposedNextCursor: nextCursor,
    committed: false,
    full,
    pagesFetched: 2,
  };
}

function storedRecord(overrides: Partial<StoredReadingRecord> & { id: string }): StoredReadingRecord {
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
    created_at: 1000,
    updated_at: 2000,
    hlc: 'h1',
    deleted_at: null,
    highlight_count: 0,
    placed_highlight_count: 0,
    linked_document_title: null,
    linked_document_available: false,
    ...overrides,
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

function buttonWithText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error('no button: ' + text);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await flush();
}

async function renderSheet() {
  await act(async () => {
    root.render(<ImportReadingSheet open onClose={() => undefined} documents={[DOC]} />);
  });
  await flush();
}

async function typeToken(value: string) {
  const input = document.querySelector<HTMLInputElement>('#readwise-token-input');
  if (!input) throw new Error('no token input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}

async function selectReadwiseAndConnect(token = TOKEN) {
  const radio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (r) => r.value === 'readwise-account'
  );
  if (!radio) throw new Error('no readwise radio');
  await click(radio);
  await typeToken('  ' + token + '  ');
  await click(buttonWithText('Connect Readwise'));
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
  backend.records = [];
  backend.clientOptions = [];
  backend.refreshCalls = [];
  backend.commits = [];
  backend.disconnects = 0;
  backend.refreshImpl = async (opts) => {
    opts.onPage?.({ endpoint: 'books' });
    opts.onPage?.({ endpoint: 'highlights' });
    return refreshResult(parsedWith([duneBook()]), NEXT_CURSOR, opts.full === true);
  };
  backend.storage.listReadingRecords = vi.fn(async () => backend.records);
  backend.storage.listImportedHighlights = vi.fn(async () => []);
  backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
    const typed = input as CommitReadingImportInput;
    backend.commits.push(typed);
    return {
      batch_id: typed.batch_id,
      duplicate: false,
      import_source_id: 'import-source:readwise-csv',
      reading_records_upserted: typed.reading_records?.length ?? 0,
      imported_highlights_upserted: typed.imported_highlights?.length ?? 0,
      annotations_materialized: typed.annotation_projections?.length ?? 0,
      highlights_placed: 1,
    };
  });
  backend.storage.undoReadingImport = vi.fn(async (batchId: string) => ({
    batch_id: batchId,
    already_undone: false,
    conflicts: [],
    restored_annotations: 0,
    restored_imported_highlights: 0,
    restored_reading_records: 0,
    restored_import_source: false,
  }));
  backend.media.readCanonicalDocument = vi.fn(async () => CANON);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
  for (const key of Object.keys(backend.media)) delete backend.media[key];
});

describe('ImportReadingSheet Readwise account', () => {
  it('shows consent copy, validates, stores the token in-session only, and disconnects', async () => {
    saveStoredReadwiseCursor(PREV_CURSOR);
    await renderSheet();
    expect(document.body.textContent).toContain('Readwise CSV export');
    const radio = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
      (r) => r.value === 'readwise-account'
    )!;
    expect(radio).toBeTruthy();
    await click(radio);

    expect(document.body.textContent).toContain('only in this tab (sessionStorage)');
    expect(document.body.textContent).toContain('never');
    expect(document.body.textContent).toContain('backups, exports, logs, or URLs');
    const tokenInput = document.querySelector<HTMLInputElement>('#readwise-token-input');
    expect(tokenInput?.type).toBe('password');

    await click(buttonWithText('Connect Readwise'));
    expect(document.body.textContent).toContain('Paste your Readwise access token first.');
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();

    await typeToken('  ' + TOKEN + '  ');
    await click(buttonWithText('Connect Readwise'));
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBe(TOKEN);
    expect(window.localStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(document.body.textContent).toContain('Connected to Readwise');
    expect(buttonWithText('Check for new highlights')).toBeTruthy();
    expect(buttonWithText('Full resync')).toBeTruthy();

    await click(buttonWithText('Disconnect'));
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(getStoredReadwiseCursor()).toBeNull();
    expect(document.body.textContent).toContain('Disconnected');
    expect(document.querySelector('#readwise-token-input')).toBeTruthy();
  });

  it('opens straight to the connected card when a tab token exists', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(PREV_CURSOR);
    await renderSheet();
    expect(document.body.textContent).toContain('Connected to Readwise');
    expect(buttonWithText('Check for new highlights')).toBeTruthy();
  });

  it('successful refresh goes through review and saves the cursor only after commit', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(PREV_CURSOR);
    await renderSheet();

    await click(buttonWithText('Check for new highlights'));
    expect(backend.refreshCalls).toHaveLength(1);
    expect(backend.refreshCalls[0].cursor).toEqual(PREV_CURSOR);
    expect(backend.refreshCalls[0].full).toBe(false);
    expect(backend.clientOptions[0].token).toBe(TOKEN);
    expect(backend.clientOptions[0].baseUrl).toBe(READWISE_DEFAULT_BASE_URL);

    expect(document.body.textContent).toContain('Found 1 book');
    expect(document.body.textContent).toContain('Dune');
    // Proposed cursor must NOT be durable yet.
    expect(getStoredReadwiseCursor()).toEqual(PREV_CURSOR);

    await click(buttonWithText('Import reading history'));
    expect(backend.commits).toHaveLength(1);
    expect(JSON.stringify(backend.commits[0])).not.toContain(TOKEN);
    expect(getStoredReadwiseCursor()).toEqual(NEXT_CURSOR);
    expect(document.body.textContent).toContain('Reading history imported');
    expect(document.body.textContent).toContain('Refresh cursor saved');
  });

  it('cancelling review (Back) leaves the previous cursor unchanged', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(PREV_CURSOR);
    await renderSheet();
    await click(buttonWithText('Check for new highlights'));
    expect(document.body.textContent).toContain('Found 1 book');
    await click(buttonWithText('Back'));
    expect(backend.commits).toHaveLength(0);
    expect(getStoredReadwiseCursor()).toEqual(PREV_CURSOR);
    expect(buttonWithText('Check for new highlights')).toBeTruthy();
  });

  it('commit failure keeps the old cursor; a retry then saves the new one', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(PREV_CURSOR);
    let attempts = 0;
    backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
      attempts++;
      if (attempts === 1) throw new Error('disk full');
      const typed = input as CommitReadingImportInput;
      backend.commits.push(typed);
      return {
        batch_id: typed.batch_id,
        duplicate: false,
        import_source_id: 'import-source:readwise-csv',
        reading_records_upserted: 1,
        imported_highlights_upserted: 2,
        annotations_materialized: 0,
        highlights_placed: 0,
      };
    });
    await renderSheet();
    await click(buttonWithText('Check for new highlights'));
    await click(buttonWithText('Import reading history'));
    expect(document.body.textContent).toContain('disk full');
    expect(getStoredReadwiseCursor()).toEqual(PREV_CURSOR);

    await click(buttonWithText('Import reading history'));
    expect(document.body.textContent).toContain('Reading history imported');
    expect(getStoredReadwiseCursor()).toEqual(NEXT_CURSOR);
  });

  it('auth failure clears the token and asks for a fresh one', async () => {
    backend.refreshImpl = async () => {
      throw new ReadwiseAuthError(401);
    };
    await renderSheet();
    await selectReadwiseAndConnect();
    await click(buttonWithText('Check for new highlights'));
    expect(document.body.textContent).toContain('rejected that access token');
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(document.querySelector('#readwise-token-input')).toBeTruthy();
  });

  it('network failure keeps the token, redacts it from errors, and offers retry', async () => {
    let calls = 0;
    backend.refreshImpl = async () => {
      calls++;
      if (calls === 1) throw new Error('network down while sending ' + TOKEN);
      return refreshResult(parsedWith([]));
    };
    await renderSheet();
    await selectReadwiseAndConnect();
    await click(buttonWithText('Check for new highlights'));
    expect(document.body.textContent).toContain('Your token is kept');
    expect(document.body.textContent).not.toContain(TOKEN);
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBe(TOKEN);

    await click(buttonWithText('Check for new highlights'));
    expect(document.body.textContent).toContain('up to date');
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBe(TOKEN);
  });

  it('full resync ignores the stored cursor and commits a fresh full-sync cursor', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor({ ...PREV_CURSOR, lastFullSyncAt: 111 });
    backend.refreshImpl = async (opts) => refreshResult(parsedWith([duneBook()]), FULL_CURSOR, opts.full === true);
    await renderSheet();
    await click(buttonWithText('Full resync'));
    expect(backend.refreshCalls[0].full).toBe(true);
    expect(backend.refreshCalls[0].cursor ?? null).toBeNull();
    await click(buttonWithText('Import reading history'));
    expect(getStoredReadwiseCursor()).toEqual(FULL_CURSOR);
  });

  it('undo restores the pre-refresh cursor', async () => {
    saveStoredReadwiseToken(TOKEN);
    saveStoredReadwiseCursor(PREV_CURSOR);
    await renderSheet();
    await click(buttonWithText('Check for new highlights'));
    await click(buttonWithText('Import reading history'));
    expect(getStoredReadwiseCursor()).toEqual(NEXT_CURSOR);

    await click(buttonWithText('Undo import'));
    expect(document.body.textContent).toContain('Import undone');
    expect(document.body.textContent).toContain('cursor was rolled back');
    expect(getStoredReadwiseCursor()).toEqual(PREV_CURSOR);
  });

  it('re-homes an Untitled placeholder to the existing record by Readwise book id', async () => {
    const existing = storedRecord({
      id: 'reading:existing-dune',
      identifiers: { source_key: '2002', readwise_book_id: '2002' },
      linked_doc_hash: 'doc-dune',
      linked_document_title: 'Dune',
      linked_document_available: true,
    });
    backend.records = [existing];
    backend.refreshImpl = async () => refreshResult(parsedWith([untitledBook('2002')]));
    saveStoredReadwiseToken(TOKEN);
    await renderSheet();
    await click(buttonWithText('Check for new highlights'));

    expect(document.body.textContent).toContain('matched to your existing book');
    expect(document.body.textContent).toContain('Dune');
    await click(buttonWithText('Import reading history'));
    expect(backend.commits).toHaveLength(1);
    const record = backend.commits[0].reading_records?.[0];
    expect(record?.id).toBe('reading:existing-dune');
    expect(record?.title).toBe('Dune');
    expect(record?.identifiers?.readwise_book_id).toBe('2002');
    expect(backend.commits[0].imported_highlights?.[0].record_id).toBe('reading:existing-dune');
  });

  it('unmatched Untitled books get a details-unavailable choice, no companion, and a skipped notice', async () => {
    backend.records = [];
    backend.refreshImpl = async () =>
      refreshResult(
        parsedWith([
          untitledBook('3003', 'A passage that appears nowhere on the shelf at all.'),
          duneBook(),
        ])
      );
    saveStoredReadwiseToken(TOKEN);
    await renderSheet();
    await click(buttonWithText('Check for new highlights'));

    expect(document.body.textContent).toContain('Book details unavailable');
    const companion = document.querySelector<HTMLInputElement>('input[value="companion"]');
    // The Dune book keeps its companion option; the Untitled one is disabled per-book.
    const companions = [...document.querySelectorAll<HTMLInputElement>('input[value="companion"]')];
    expect(companions.some((c) => c.disabled)).toBe(true);
    expect(companion).toBeTruthy();

    const skipUntitled = [...document.querySelectorAll<HTMLInputElement>('input[value="skip"]')][0];
    await click(skipUntitled);
    await click(buttonWithText('Import reading history'));
    expect(backend.commits).toHaveLength(1);
    const titles = (backend.commits[0].reading_records ?? []).map((r) => r.title);
    expect(titles).not.toContain('Untitled');
    expect(document.body.textContent).toContain('1 book was skipped');
    expect(document.body.textContent).toContain('will not reappear');
    expect(document.body.textContent).toContain('Full resync');
  });
});

describe('Untitled placeholder re-homing helpers', () => {
  it('matches by ASIN identifier case-insensitively when no source key matches', () => {
    const record = storedRecord({ id: 'r-asin', identifiers: { asin: 'b000asin01' } });
    const book = {
      title: 'Untitled',
      identifiers: { asin: 'B000ASIN01' },
      highlights: [{ kind: 'highlight' as const, quote: 'q' }],
    };
    const match = findExistingRecordForUntitledPlaceholder(book, [record]);
    expect(match?.record.id).toBe('r-asin');
    expect(match?.via).toBe('identifier');
  });

  it('matches by readwise_book_id identifier', () => {
    const record = storedRecord({ id: 'r-rw', identifiers: { readwise_book_id: '777' } });
    const book = {
      title: 'Untitled',
      sourceKey: '777',
      identifiers: { bookId: '777' },
      highlights: [{ kind: 'highlight' as const, quote: 'q' }],
    };
    expect(findExistingRecordForUntitledPlaceholder(book, [record])?.via).toBe('readwise_book_id');
  });

  it('retitles rehomed books without mutating the input, and reports unmatched', () => {
    const record = storedRecord({
      id: 'r-dune',
      title: 'Dune',
      author: 'Frank Herbert',
      identifiers: { source_key: '2002' },
    });
    const parsed = parsedWith([untitledBook('2002'), untitledBook('9999', 'orphan quote')]);
    const result = rehomeUntitledReadwisePlaceholders(parsed, [record]);
    expect(result.parsed.books[0].title).toBe('Dune');
    expect(result.parsed.books[0].author).toBe('Frank Herbert');
    expect(parsed.books[0].title).toBe('Untitled');
    expect(result.detailsByIndex.get(0)?.status).toBe('rehomed');
    expect(result.detailsByIndex.get(1)?.status).toBe('unmatched');
  });

  it('prepareReadingImport never overwrites an existing title with Untitled', () => {
    const record = storedRecord({
      id: 'r-dune',
      title: 'Dune',
      author: 'Frank Herbert',
      identifiers: { source_key: '2002', readwise_book_id: '2002' },
    });
    const parsed = parsedWith([untitledBook('2002')]);
    const { input } = prepareReadingImport({
      parsed,
      choices: new Map([[0, { kind: 'companion' }]]),
      canonicalDocsByHash: new Map(),
      existingRecords: [record],
      authorId: 'reader-me',
      batchId: 'batch-untitled',
      now: 1700000000000,
    });
    expect(input.reading_records?.[0].id).toBe('r-dune');
    expect(input.reading_records?.[0].title).toBe('Dune');
  });
});