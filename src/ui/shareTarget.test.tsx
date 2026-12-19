// @vitest-environment happy-dom
/** Share to Marge: the service worker parks a file, the shelf opens it on boot. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { MAX_INBOX_TEXT_CHARS } from '../core/capture';
import { LibraryShelf } from './LibraryShelf';

// Capture Anywhere is parked (Simplicity audit); these tests exercise its share path, so turn it on here.
vi.mock('../config/features', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/features')>();
  return { ...actual, FEATURES: { ...actual.FEATURES, captureAnywhere: true } };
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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHARED_URL = 'http://localhost:3000/__shared-file';
const SHARED_TEXT_URL = 'http://localhost:3000/__shared-text';
const cacheStore = new Map<
  string,
  {
    headers: Headers;
    blob: () => Promise<Blob>;
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
  }
>();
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
    listReadingRecords: async () => [],
    listImportedHighlights: async () => [],
    commitReadingImport: async (input: { source?: { kind?: string } | null }) => {
      backend.calls.push('commit:' + (input.source?.kind ?? ''));
      return { batch_id: 'batch-share', duplicate: false };
    },
    undoReadingImport: async () => ({ ok: true }),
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

  it('opens Capture for a text+URL share, clears the handoff, and saves it as a share capture', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
      text: async () =>
        JSON.stringify({
          title: 'An Article',
          text: 'words worth keeping',
          url: 'https://example.com/article#section',
        }),
    });

    await mount();
    await flush();

    const quote = document.querySelector<HTMLTextAreaElement>('#capture-quote');
    expect(quote?.value).toContain('words worth keeping');
    const note = document.querySelector<HTMLTextAreaElement>('#capture-note');
    expect(note?.value).toContain('An Article');
    expect(note?.value).toContain('https://example.com/article');
    expect(note?.value).not.toContain('#section');
    expect(cacheDeletes).toContain(SHARED_TEXT_URL);
    expect(window.location.search).not.toContain('shared');
    expect(backend.calls.some((c) => c.startsWith('ingest:'))).toBe(false);

    const save = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Save capture')
    )!;
    await act(async () => save.click());
    await flush();
    expect(backend.calls).toContain('commit:capture-share');
    expect(document.body.textContent).toContain('Saved to Unsorted captures');
  });

  it('opens Capture for a URL-only share with the link as the note', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
      text: async () =>
        JSON.stringify({ title: 'Just a link', text: '', url: 'https://example.com/only' }),
    });

    await mount();
    await flush();

    expect(document.querySelector<HTMLTextAreaElement>('#capture-note')!.value).toContain(
      'https://example.com/only'
    );
    const save = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Save capture')
    )!;
    expect((save as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps an oversized text share parked and surfaces the validation error', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
      text: async () =>
        JSON.stringify({
          title: 'Huge Share',
          text: 'x'.repeat(MAX_INBOX_TEXT_CHARS + 1),
          url: '',
        }),
    });

    await mount();
    await flush();

    expect(document.querySelector('#capture-quote')).toBeNull();
    expect(cacheDeletes).not.toContain(SHARED_TEXT_URL);
    expect(cacheStore.has(SHARED_TEXT_URL)).toBe(true);
    expect(document.body.textContent).toContain(
      `Text exceeds ${MAX_INBOX_TEXT_CHARS} characters`
    );
    expect(backend.calls).toEqual([]);
  });

  it('keeps an invalid-URL text share parked and reports the error', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
      text: async () =>
        JSON.stringify({ title: 'Bad link', text: '', url: 'javascript:alert(1)' }),
    });

    await mount();
    await flush();

    expect(document.querySelector('#capture-quote')).toBeNull();
    expect(cacheDeletes).not.toContain(SHARED_TEXT_URL);
    expect(cacheStore.has(SHARED_TEXT_URL)).toBe(true);
    expect(document.body.textContent).toContain('Unsupported URL scheme');
    expect(backend.calls).toEqual([]);
  });

  it('opens a parked file and clears a stale text slot when both exist', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['{}'], { type: 'application/json' }),
      text: async () =>
        JSON.stringify({ title: 'Stale text', text: 'old words', url: '' }),
    });
    cacheStore.set(SHARED_URL, {
      headers: new Headers({
        'Content-Type': 'application/epub+zip',
        'X-Shared-Filename': encodeURIComponent('Shared Book.epub'),
      }),
      blob: async () => new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'application/epub+zip' }),
    });

    await mount();
    await flush();

    expect(backend.calls).toContain('ingest:Shared Book.epub:5');
    expect(opened.map((doc) => doc.cts_hash)).toEqual(['shared-hash']);
    expect(document.querySelector('#capture-quote')).toBeNull();
    expect(cacheDeletes).toContain(SHARED_TEXT_URL);
    expect(cacheDeletes).toContain(SHARED_URL);
  });

  it('drops a corrupt text payload gracefully', async () => {
    window.history.replaceState(null, '', '/?shared=1');
    cacheStore.set(SHARED_TEXT_URL, {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      blob: async () => new Blob(['nope'], { type: 'application/json' }),
      text: async () => 'not-json{',
    });

    await mount();
    await flush();

    expect(document.querySelector('#capture-quote')).toBeNull();
    expect(cacheDeletes).toContain(SHARED_TEXT_URL);
    expect(backend.calls).toEqual([]);
  });

  it('keeps the OS file share target in the manifest and drops text/URL params while Capture Anywhere is parked', () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'public/manifest.webmanifest'), 'utf8')
    ) as {
      share_target?: {
        action?: string;
        method?: string;
        enctype?: string;
        params?: Record<string, unknown>;
      };
    };
    const shareTarget = manifest.share_target;
    expect(shareTarget).toBeDefined();
    expect(shareTarget?.action).toBe('/share-target');
    expect(shareTarget?.method).toBe('POST');
    expect(shareTarget?.enctype).toBe('multipart/form-data');
    const params = shareTarget?.params ?? {};
    expect(params).not.toHaveProperty('text');
    expect(params).not.toHaveProperty('url');
    expect(params).not.toHaveProperty('title');
    const files = params.files as Array<{ name: string; accept: string[] }>;
    expect(Array.isArray(files)).toBe(true);
    expect(files[0].name).toBe('file');
    expect(files[0].accept).toContain('.epub');
  });

  it('does nothing when the address has no shared marker', async () => {
    await mount();
    expect(backend.calls).toEqual([]);
    expect(opened).toEqual([]);
  });
});
