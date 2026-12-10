// @vitest-environment happy-dom
/** Share to Marge: the service worker parks a file, the shelf opens it on boot. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { LibraryShelf } from './LibraryShelf';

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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHARED_URL = 'http://localhost:3000/__shared-file';
const cacheStore = new Map<string, { headers: Headers; blob: () => Promise<Blob> }>();
const cacheDeletes: string[] = [];

let root: Root | null = null;
let opened: StoredDocumentWithProgress[] = [];

const flush = () =>
  act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });

async function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(LibraryShelf, {
        documents: [],
        storageMode: 'opfs',
        retrying: false,
        onRetryStorage: () => undefined,
        loading: false,
        onOpenBook: (doc: StoredDocumentWithProgress) => {
          opened.push(doc);
        },
        onShareBook: () => undefined,
        onDocumentsChanged: async () => [],
      })
    );
  });
  await flush();
}

beforeEach(() => {
  window.localStorage.clear();
  opened = [];
  cacheStore.clear();
  cacheDeletes.length = 0;
  backend.calls = [];

  vi.stubGlobal('caches', {
    open: async () => ({
      match: async (url: string) => cacheStore.get(String(url)),
      delete: async (url: string) => {
        cacheDeletes.push(String(url));
        return cacheStore.delete(String(url));
      },
      put: async () => undefined,
    }),
  });

  Object.assign(backend.storage, {
    listDocumentsMissingMeta: async () => [],
    listDocuments: async () => [],
    listDeletedDocuments: async () => [],
    upsertDocument: async () => ({ ok: true }),
    upsertDocumentMeta: async () => ({ ok: true }),
    indexDocumentBlocks: async () => ({ ok: true }),
  });
  Object.assign(backend.media, {
    readCanonicalDocument: async () => ({ blocks: [] }),
    ingestDocument: async (bytes: Uint8Array, filename: string) => {
      backend.calls.push(`ingest:${filename}:${bytes.byteLength}`);
      return {
        cts_hash: 'shared-hash',
        title: 'Shared Book',
        opfs_cts_path: '/docs/shared-hash.cts.json',
        total_blocks: 12,
        shingle_signature: [],
        author: null,
        language: null,
        cover_asset_id: null,
      };
    },
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('share to marge', () => {
  it('opens the shared book and clears the handoff', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_URL, {
      headers: new Headers({
        'Content-Type': 'application/epub+zip',
        'X-Shared-Filename': encodeURIComponent('Shared Book.epub'),
      }),
      blob: async () => new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'application/epub+zip' }),
    });

    await mount();

    expect(backend.calls).toContain('ingest:Shared Book.epub:5');
    expect(opened.map((doc) => doc.cts_hash)).toEqual(['shared-hash']);
    expect(cacheDeletes).toContain(SHARED_URL);
    expect(window.location.search).not.toContain('shared');
  });

  it('does nothing when the address has no shared marker', async () => {
    await mount();
    expect(backend.calls).toEqual([]);
    expect(opened).toEqual([]);
  });
});
