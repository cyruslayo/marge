// @vitest-environment happy-dom
/**
 * Real Readwise client + stubbed global fetch: verifies the sheet wires
 * the stored token/cursor into actual requests (updated_after query,
 * Authorization header, relay-free default base) and that a real 401
 * clears the remembered token.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalDocument } from '../core/types';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { ImportReadingSheet } from './ImportReadingSheet';
import {
  READWISE_TOKEN_SESSION_STORAGE_KEY,
  getStoredReadwiseCursor,
  resetReadwiseUiStoreMemoryForTests,
  saveStoredReadwiseCursor,
  saveStoredReadwiseToken,
} from './readwiseUiStore';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  fetchImpl: null as null | ((url: string, init: { headers: Record<string, string> }) => Promise<unknown>),
  urls: [] as string[],
  authHeaders: [] as string[],
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = 'fetch-token-999';
const PREV = { updatedAfter: '2024-01-15T10:00:00.000Z', version: 1 as const };

const CANON: CanonicalDocument = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  author: 'Frank Herbert',
  shingle_signature: [],
  total_blocks: 2,
  blocks: [
    { block_index: 0, text: 'Chapter One begins here.', normalized_text: 'chapter one begins here.', chapter_index: 0 },
    {
      block_index: 1,
      text: 'I must not fear. Fear is the mind-killer. It is a journey.',
      normalized_text: 'i must not fear. fear is the mind-killer. it is a journey.',
      chapter_index: 0,
    },
  ],
  chapters: [{ chapter_index: 0, title: 'Chapter One', start_block: 0 }],
} as CanonicalDocument;

const DOC: StoredDocumentWithProgress = {
  cts_hash: 'doc-dune',
  title: 'Dune',
  opfs_cts_path: '/docs/doc-dune.cts.json',
  total_blocks: 2,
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

function page(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

let root: Root;
let container: HTMLDivElement;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 14; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await flush();
}

function buttonWithText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error('no button: ' + text);
  return found;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
  backend.urls = [];
  backend.authHeaders = [];
  backend.fetchImpl = async (url: string) => {
    if (url.includes('/books')) {
      return page({
        count: 1,
        next: null,
        results: [
          { id: 1001, title: 'Dune', author: 'Frank Herbert', category: 'book', asin: 'B000DUNE0001', updated_at: '2024-03-01T00:00:00.000Z' },
        ],
      });
    }
    return page({
      count: 1,
      next: null,
      results: [
        {
          id: 55,
          book_id: 1001,
          text: 'I must not fear. Fear is the mind-killer.',
          location: 88,
          location_type: 'location',
          highlighted_at: '2024-03-04T09:00:00.000Z',
          updated_at: '2024-03-04T09:00:00.000Z',
          color: 'yellow',
        },
      ],
    });
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
      const href = String(url);
      backend.urls.push(href);
      backend.authHeaders.push(init?.headers?.Authorization ?? '');
      if (!backend.fetchImpl) throw new Error('no fetch impl');
      return backend.fetchImpl(href, { headers: init?.headers ?? {} });
    })
  );
  backend.storage.listReadingRecords = vi.fn(async () => []);
  backend.storage.listImportedHighlights = vi.fn(async () => []);
  backend.storage.commitReadingImport = vi.fn(async (input: unknown) => {
    const typed = input as { batch_id: string; reading_records?: unknown[]; imported_highlights?: unknown[] };
    return {
      batch_id: typed.batch_id,
      duplicate: false,
      import_source_id: 'import-source:readwise-csv',
      reading_records_upserted: typed.reading_records?.length ?? 0,
      imported_highlights_upserted: typed.imported_highlights?.length ?? 0,
      annotations_materialized: 0,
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  resetReadwiseUiStoreMemoryForTests();
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
  for (const key of Object.keys(backend.media)) delete backend.media[key];
});

async function renderAndCheck() {
  saveStoredReadwiseToken(TOKEN);
  saveStoredReadwiseCursor(PREV);
  await act(async () => {
    root.render(<ImportReadingSheet open onClose={() => undefined} documents={[DOC]} />);
  });
  await flush();
  await click(buttonWithText('Check for new highlights'));
}

describe('ImportReadingSheet with the real Readwise client (stubbed fetch)', () => {
  it('sends updated_after + Authorization header, reviews, commits, then advances the cursor', async () => {
    await renderAndCheck();
    expect(backend.urls.length).toBeGreaterThanOrEqual(2);
    expect(backend.urls.every((u) => u.startsWith('https://readwise.io/api/v2/'))).toBe(true);
    expect(backend.urls.every((u) => u.includes('updated_after=' + encodeURIComponent(PREV.updatedAfter)))).toBe(true);
    expect(backend.authHeaders.every((h) => h === 'Token ' + TOKEN)).toBe(true);
    expect(backend.urls.join(' ')).not.toContain(TOKEN);

    expect(document.body.textContent).toContain('Found 1 book');
    expect(document.body.textContent).toContain('Dune');
    expect(getStoredReadwiseCursor()).toEqual(PREV);

    await click(buttonWithText('Import reading history'));
    expect(document.body.textContent).toContain('Reading history imported');
    const advanced = getStoredReadwiseCursor();
    expect(advanced?.updatedAfter).not.toBe(PREV.updatedAfter);
    expect(Date.parse(advanced?.updatedAfter ?? '')).toBeGreaterThan(Date.parse(PREV.updatedAfter));
  });

  it('a real 401 clears the remembered token and prompts to paste a fresh one', async () => {
    backend.fetchImpl = async () => page({ detail: 'Invalid token' }, 401);
    await renderAndCheck();
    expect(document.body.textContent).toContain('rejected that access token');
    expect(window.sessionStorage.getItem(READWISE_TOKEN_SESSION_STORAGE_KEY)).toBeNull();
    expect(document.querySelector('#readwise-token-input')).toBeTruthy();
  });
});