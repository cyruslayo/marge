// @vitest-environment happy-dom
/**
 * Unsorted captures must never open as linkable companion notebooks from
 * Recall or From your margins; those routes go to All Notes instead.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress, StoredReadingRecord } from '../workers/rpcTypes';
import { LibraryShelf } from './LibraryShelf';

// Recall search and From your margins are parked (Simplicity audit); turn them on for these tests.
vi.mock('../config/features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/features')>();
  return {
    ...actual,
    FEATURES: { ...actual.FEATURES, smartSearch: true, resurfacing: true },
  };
});

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  calls: [] as string[],
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

vi.mock('./RecallSearchSheet', async () => {
  const React = await import('react');
  return {
    RecallSearchSheet: (props: {
      onOpenItem?: (entry: unknown) => void;
      onClose?: () => void;
    }) =>
      React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'recall-unsorted',
            onClick: () => {
              props.onOpenItem?.({
                item: {
                  id: 'item-capture',
                  kind: 'capture',
                  bookTitle: 'Unsorted captures',
                  text: 'A capture',
                  createdAt: 1,
                },
                locator: {
                  source: 'imported-highlight',
                  recordId: 'reading:unsorted',
                  highlightId: 'cap-1',
                },
              });
              props.onClose?.();
            },
          },
          'Open unsorted recall'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'recall-companion',
            onClick: () => {
              props.onOpenItem?.({
                item: {
                  id: 'item-companion',
                  kind: 'highlight',
                  bookTitle: 'Dune',
                  text: 'Quote',
                  createdAt: 1,
                },
                locator: {
                  source: 'imported-highlight',
                  recordId: 'reading:fp:abc',
                  highlightId: 'h-1',
                },
              });
              props.onClose?.();
            },
          },
          'Open companion recall'
        )
      ),
  };
});

vi.mock('./FromYourMarginsSheet', async () => {
  const React = await import('react');
  return {
    FromYourMarginsSheet: (props: {
      onOpenItem?: (entry: unknown) => void;
      onClose?: () => void;
    }) =>
      React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'margins-unsorted',
            onClick: () => {
              props.onOpenItem?.({
                item: {
                  id: 'item-capture-margin',
                  kind: 'capture',
                  bookTitle: 'Unsorted captures',
                  text: 'A capture',
                  createdAt: 1,
                },
                locator: {
                  source: 'imported-highlight',
                  recordId: 'reading:unsorted',
                  highlightId: 'cap-2',
                },
              });
              props.onClose?.();
            },
          },
          'Open unsorted margin'
        )
      ),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function record(overrides: Partial<StoredReadingRecord> = {}): StoredReadingRecord {
  return {
    id: 'reading:fp:abc',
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
    highlight_count: 2,
    placed_highlight_count: 0,
    linked_document_title: null,
    linked_document_available: false,
    ...overrides,
  };
}

let root: Root | null = null;
let notesOpened: Array<string | null> = [];

const flush = () =>
  act(async () => {
    for (let i = 0; i < 15; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

async function mount(records: StoredReadingRecord[]) {
  notesOpened = [];
  backend.calls = [];
  backend.storage.listReadingRecords = async () => records;
  backend.storage.listImportedHighlights = async (recordId: string) => {
    backend.calls.push('highlights:' + recordId);
    return [];
  };
  backend.storage.countVisibleAnnotationsByDoc = async () => ({});
  backend.storage.listAllNotes = async () => [];
  backend.storage.countHiddenAnnotations = async () => 0;
  backend.storage.listDocumentsMissingMeta = async () => [];
  backend.storage.listDocuments = async () => [];
  backend.storage.listDeletedDocuments = async () => [];
  backend.storage.upsertDocument = async () => ({ ok: true });
  backend.storage.upsertDocumentMeta = async () => ({ ok: true });
  backend.storage.indexDocumentBlocks = async () => ({ ok: true });
  backend.storage.linkReadingRecordToDocument = async (
    recordId: string,
    docHash: string
  ) => {
    backend.calls.push('link:' + recordId + ':' + docHash);
    return record({ linked_doc_hash: docHash });
  };
  backend.media.readCanonicalDocument = async () => ({ blocks: [] });
  backend.media.ingestDocument = async () => {
    throw new Error('not used');
  };
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(LibraryShelf, {
        documents: [DOC],
        storageMode: 'opfs',
        retrying: false,
        onRetryStorage: () => undefined,
        loading: false,
        onOpenBook: () => undefined,
        onShareBook: () => undefined,
        onOpenNotes: (hash: string | null) => {
          notesOpened.push(hash);
        },
        onDocumentsChanged: async () => [],
      })
    );
  });
  await flush();
}

async function click(el: Element | null) {
  if (!el) throw new Error('Element not found');
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function buttonWithText(text: string): HTMLButtonElement | null {
  return (
    [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === text
    ) as HTMLButtonElement | undefined
  ) ?? null;
}

beforeEach(() => {
  window.localStorage.clear();
  backend.calls = [];
  for (const key of Object.keys(backend.storage)) delete backend.storage[key];
  for (const key of Object.keys(backend.media)) delete backend.media[key];
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('unsorted captures in Recall and From your margins', () => {
  it('routes an unsorted Recall result to notes instead of the companion notebook', async () => {
    await mount([record({ id: 'reading:unsorted', title: 'Unsorted captures', author: null })]);

    await click(buttonWithText('Recall search'));
    await click(document.querySelector('[data-testid="recall-unsorted"]'));

    expect(notesOpened).toEqual([null]);
    expect(document.querySelector('[aria-label="Link this book in Marge"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Bring this book into Marge');
    expect(document.body.textContent).not.toContain('Unsorted captures');
    expect(backend.calls.some((c) => c.startsWith('link:'))).toBe(false);
    expect(backend.calls.some((c) => c.startsWith('highlights:reading:unsorted'))).toBe(false);
  });

  it('routes an unsorted From your margins result to notes instead of the companion notebook', async () => {
    await mount([record({ id: 'reading:unsorted', title: 'Unsorted captures', author: null })]);

    await click(buttonWithText('From your margins'));
    await click(document.querySelector('[data-testid="margins-unsorted"]'));

    expect(notesOpened).toEqual([null]);
    expect(document.querySelector('[aria-label="Link this book in Marge"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Bring this book into Marge');
    expect(document.body.textContent).not.toContain('Unsorted captures');
    expect(backend.calls.some((c) => c.startsWith('link:'))).toBe(false);
    expect(backend.calls.some((c) => c.startsWith('highlights:reading:unsorted'))).toBe(false);
  });

  it('still opens a normal companion result from Recall as a companion notebook', async () => {
    await mount([record()]);

    await click(buttonWithText('Recall search'));
    await click(document.querySelector('[data-testid="recall-companion"]'));

    expect(notesOpened).toEqual([]);
    expect(document.querySelector('[aria-label="Link this book in Marge"]')).toBeTruthy();
    expect(document.body.textContent).toContain('Bring this book into Marge');
    expect(backend.calls).toContain('highlights:reading:fp:abc');
  });
});
