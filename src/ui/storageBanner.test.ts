// @vitest-environment happy-dom
/** A session that cannot save must say so, and must not accept books. */
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StorageStatus, StoredDocumentWithProgress } from '../workers/rpcTypes';
import App from './App';
import { LOCKED_MESSAGE, UNAVAILABLE_MESSAGE } from './StorageBanner';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, unknown>,
  media: {} as Record<string, unknown>,
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved: StoredDocumentWithProgress = {
  cts_hash: 'abc',
  title: 'A Saved Book',
  opfs_cts_path: '/docs/abc.json',
  total_blocks: 10,
  shingle_signature: [],
  created_at: 1,
  high_water_block: 0,
  high_water_offset: 0,
  progress_updated_at: 1,
  author: null,
  language: null,
  cover_asset_id: null,
  progress_pct: null,
  finished_at: null,
  last_opened_at: null,
};

let status: StorageStatus;
let listeners: Set<(next: StorageStatus) => void>;
let ingest: ReturnType<typeof vi.fn>;
let unmount: () => Promise<void>;

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

beforeEach(() => {
  window.localStorage.clear();
  listeners = new Set();
  ingest = vi.fn(async () => {
    throw new Error('stop after the call');
  });
  const report = async () => {
    listeners.forEach((listener) => listener(status));
    return status;
  };
  Object.assign(backend.storage, {
    init: vi.fn(report),
    retryStorage: vi.fn(async () => {
      status = { storageMode: 'opfs' };
      return report();
    }),
    onStatusChange: (listener: (next: StorageStatus) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    listDocuments: async () => (status.storageMode === 'opfs' ? [saved] : []),
    listDocumentsMissingMeta: async () => [],
  });
  Object.assign(backend.media, { ingestDocument: ingest, ingestEpub: ingest });
});

afterEach(async () => {
  await unmount();
  document.body.innerHTML = '';
});

async function openApp() {
  // Landing is the front door since the marketing page shipped; deep-link to the shelf.
  window.history.replaceState(null, '', '#shelf');
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(StrictMode, null, createElement(App))));
  unmount = () => act(async () => root.unmount());
  await settle();
}

const buttons = (name: string) =>
  Array.from(document.querySelectorAll('button')).filter((b) => b.textContent?.includes(name));
const banner = () => document.querySelector('[role="alert"]');

async function chooseFile() {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [new File(['x'], 'book.epub')],
  });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
  await settle();
}

async function dropFile() {
  // The whole shelf page takes a dropped file.
  const zone = document.querySelector('main')!;
  const drop = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
    dataTransfer: { types: ['Files'], files: [new File(['x'], 'book.epub')] },
  });
  await act(async () => void zone.dispatchEvent(drop));
  await settle();
}

describe('Temporary storage warning', () => {
  it('blocks imports while another tab holds storage, until Retry succeeds', async () => {
    status = { storageMode: 'memory', storageReason: 'locked_by_another_tab' };
    await openApp();

    expect(banner()?.textContent).toContain(LOCKED_MESSAGE);
    expect(buttons('✕')).toHaveLength(0);
    for (const button of [...buttons('Import'), ...buttons('Load Sample Book')]) {
      expect(button.disabled, button.textContent ?? '').toBe(true);
    }
    await chooseFile();
    await dropFile();
    expect(ingest).not.toHaveBeenCalled();

    await act(async () => buttons('Retry')[0].click());
    await settle();

    expect(banner()).toBeNull();
    expect(document.body.textContent).toContain('A Saved Book');
    expect(buttons('Import').every((button) => !button.disabled)).toBe(true);
    await chooseFile();
    expect(ingest).toHaveBeenCalledTimes(1);
    await dropFile();
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it('explains unavailable storage differently', async () => {
    status = { storageMode: 'memory', storageReason: 'opfs_unavailable' };
    await openApp();
    expect(banner()?.textContent).toContain(UNAVAILABLE_MESSAGE);
  });

  it('shows no warning when books can be saved', async () => {
    status = { storageMode: 'opfs' };
    await openApp();
    expect(banner()).toBeNull();
    expect(document.body.textContent).toContain('A Saved Book');
  });
});
