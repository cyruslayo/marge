// @vitest-environment happy-dom
/** The notebook routes: #notes/<hash> and #notes, and "Open in book" handing the block to the reader. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => unknown>,
  media: {} as Record<string, (...args: never[]) => unknown>,
  reader: { props: null as null | Record<string, unknown> },
}));

vi.mock('../workers/workerClient', () => {
  // Any method a test does not stub answers with a harmless success.
  const client = (table: Record<string, unknown>) =>
    new Proxy(table, {
      get: (_t, prop: string) => {
        if (prop === 'onStatusChange') return () => () => undefined;
        if (prop in backend.storage && table === backend.storage) return backend.storage[prop];
        if (prop in backend.media && table === backend.media) return backend.media[prop];
        return async () => ({ ok: true });
      },
    });
  return {
    storageClient: client(backend.storage),
    mediaClient: client(backend.media),
    broadcastBookDeleted: () => undefined,
    onBookDeleted: () => () => undefined,
  };
});

vi.mock('./ReaderView', () => ({
  ReaderView: (props: Record<string, unknown>) => {
    backend.reader.props = props;
    return null;
  },
}));

import App from './App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  opfs_cts_path: '/docs/doc_a.cts.json',
  total_blocks: 10,
  shingle_signature: [],
  created_at: 1_000,
  high_water_block: 3,
  high_water_offset: 0,
  progress_updated_at: 1_000,
  author: null,
  language: null,
  cover_asset_id: null,
  progress_pct: 30,
  finished_at: null,
  last_opened_at: null,
} as StoredDocumentWithProgress;

const NOTE = {
  id: 'n1',
  doc_hash: 'doc_a',
  group_id: 'local-circle',
  author_id: 'friend-ann',
  type: 'highlight',
  anchor: {
    source_cts_hash: 'doc_a',
    block_index: 2,
    start_offset: 0,
    end_offset: 5,
    relative_progress: 0.2,
    exact: 'Quote two',
    prefix: '',
    suffix: '',
  },
  created_at: 2_000,
  sync_status: 'local',
  local_doc_hash: 'doc_a',
  local_block_index: 2,
  local_start_offset: 0,
  local_end_offset: 5,
  resolution_status: 'exact',
  doc_title: 'Alpha Quest',
  doc_author: null,
};

const CANON = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  total_blocks: 10,
  shingle_signature: [],
  blocks: Array.from({ length: 10 }, (_, i) => ({ block_index: i, text: '', normalized_text: '', chapter_index: 0 })),
  chapters: [{ chapter_index: 0, title: 'One', start_block: 0 }],
};

let root: Root;
let container: HTMLDivElement;

async function settle(ready?: () => boolean) {
  const deadline = Date.now() + 3000;
  for (;;) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (!ready || ready() || Date.now() > deadline) break;
  }
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  backend.storage.init = async () => ({ storageMode: 'opfs' });
  backend.storage.listDocuments = async () => [DOC];
  backend.storage.listDocumentsMissingMeta = async () => [];
  backend.storage.countVisibleAnnotationsByDoc = async () => ({ doc_a: 1 });
  backend.storage.getBookNotebook = async () => [NOTE];
  backend.storage.listAllNotes = async () => [NOTE];
  backend.storage.countHiddenAnnotations = async () => 0;
  backend.media.readCanonicalDocument = async () => CANON;
  backend.reader.props = null;
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, '', '/');
});

describe('notebook routes', () => {
  it('#notes/<hash> opens that book notebook, and "Open in book" jumps to the block', async () => {
    window.history.replaceState(null, '', '/#notes/doc_a');
    await act(async () => {
      root.render(<App />);
    });
    await settle(() => Boolean(document.querySelector('article')));

    const article = document.querySelector('article')!;
    expect(article.textContent).toContain('Quote two');
    const open = [...article.querySelectorAll('button')].find((b) => b.textContent === 'Open in book')!;
    await act(async () => {
      open.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.location.hash).toBe('#read/doc_a');
    expect(backend.reader.props?.pendingJump).toEqual({ blockIndex: 2 });
  });

  it('#notes opens the all-notes view grouped by book', async () => {
    window.history.replaceState(null, '', '/#notes');
    await act(async () => {
      root.render(<App />);
    });
    await settle(
      () => document.querySelector('h1')?.textContent === 'All notes' && Boolean(document.querySelector('section'))
    );

    expect(document.querySelector('h1')?.textContent).toBe('All notes');
    const heading = document.querySelector('section')?.getAttribute('aria-label');
    expect(heading).toBe('Alpha Quest');
  });
});
