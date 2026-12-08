// @vitest-environment happy-dom
/** Removing a book, Undo, and the finishing of removals: the hook and toast, storage mocked. */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { UndoToast, UNDO_TOAST_MS } from './UndoToast';
import { finishPendingBookDeletions, useBookDelete } from './useBookDelete';

const backend = vi.hoisted(() => ({
  storage: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  media: {} as Record<string, (...args: never[]) => Promise<unknown>>,
  broadcast: (() => undefined) as (hash: string) => void,
  calls: [] as string[],
}));

vi.mock('../workers/workerClient', () => ({
  storageClient: backend.storage,
  mediaClient: backend.media,
  broadcastBookDeleted: (hash: string) => backend.broadcast(hash),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function book(hash: string, title = `Book ${hash}`): StoredDocumentWithProgress {
  return {
    cts_hash: hash,
    title,
    opfs_cts_path: `/docs/${hash}.cts.json`,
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
}

type Api = ReturnType<typeof useBookDelete>;
let api: Api | null = null;
let root: Root | null = null;
let onChanged: ReturnType<typeof vi.fn>;

function Harness() {
  const hook = useBookDelete({ onChanged });
  api = hook;
  return createElement(UndoToast, {
    toast: hook.toast,
    raised: false,
    onUndo: () => void hook.undo(),
    onDismiss: hook.dismiss,
  });
}

function mount() {
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  return act(async () => {
    root!.render(createElement(Harness));
  });
}

/** Lets the chained purge, file removal and reload finish. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

const text = () => document.body.textContent ?? '';
const undoButton = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo') ?? null;

beforeEach(() => {
  backend.calls = [];
  window.localStorage.clear();
  onChanged = vi.fn(async () => undefined);
  backend.broadcast = vi.fn();
  Object.assign(backend.storage, {
    deleteDocument: async (hash: string) => {
      backend.calls.push(`delete:${hash}`);
      return { ok: true };
    },
    restoreDocument: async (hash: string) => {
      backend.calls.push(`restore:${hash}`);
      return { ok: true };
    },
    purgeDocument: async (hash: string) => {
      backend.calls.push(`purge:${hash}`);
      return {
        purged: true,
        audio_paths: [`/audio/${hash}.opus`],
        opfs_cts_path: `/docs/${hash}.cts.json`,
      };
    },
    listDeletedDocuments: async () => [],
  });
  Object.assign(backend.media, {
    deleteDocumentFiles: async (input: { cts_hash: string }) => {
      // The group key must still be there while files are removed; clearing it comes after.
      const key = window.localStorage.getItem(`marge:doc-group:${input.cts_hash}`);
      backend.calls.push(`files:${input.cts_hash}:${key === null ? 'no-key' : 'key'}`);
      return { ok: true, failed: [] };
    },
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  await flush();
  vi.useRealTimers();
  document.body.innerHTML = '';
  api = null;
});

describe('Removing a book', () => {
  it('hides the book at once, and Undo restores it without purging anything', async () => {
    window.localStorage.setItem('marge:doc-group:undo-a', 'circle-1');
    await mount();

    await act(async () => {
      await api!.removeBooks([book('undo-a', 'Dune')]);
    });
    expect(api!.pendingHidden.has('undo-a')).toBe(true);
    expect(text()).toContain('Removed “Dune”');
    expect(backend.broadcast).toHaveBeenCalledWith('undo-a');

    await act(async () => undoButton()!.click());
    await flush();

    expect(backend.calls).toEqual(['delete:undo-a', 'restore:undo-a']);
    expect(api!.pendingHidden.has('undo-a')).toBe(false);
    expect(window.localStorage.getItem('marge:doc-group:undo-a')).toBe('circle-1');
  });

  it('when the toast expires, purges the rows, then removes the files, then clears the circle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    window.localStorage.setItem('marge:doc-group:expire-a', 'circle-2');
    await mount();

    await act(async () => {
      await api!.removeBooks([book('expire-a')]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNDO_TOAST_MS + 100);
    });
    await flush();

    expect(backend.calls).toEqual([
      'delete:expire-a',
      'purge:expire-a',
      'files:expire-a:key',
    ]);
    expect(window.localStorage.getItem('marge:doc-group:expire-a')).toBeNull();
    expect(api!.pendingHidden.has('expire-a')).toBe(false);
    expect(onChanged).toHaveBeenCalled();
  });

  it('a second removal makes the first one final, and Undo then covers only the second', async () => {
    await mount();

    await act(async () => {
      await api!.removeBooks([book('second-a', 'First')]);
    });
    await act(async () => {
      await api!.removeBooks([book('second-b', 'Second')]);
    });
    await flush();

    expect(backend.calls).toContain('purge:second-a');
    expect(backend.calls).toContain('files:second-a:no-key');
    expect(backend.calls).not.toContain('purge:second-b');
    expect(text()).toContain('Removed “Second”');
    expect(text()).not.toContain('Removed “First”');

    await act(async () => undoButton()!.click());
    await flush();

    expect(backend.calls).toContain('restore:second-b');
    expect(backend.calls).not.toContain('restore:second-a');
    expect(api!.pendingHidden.size).toBe(0);
  });

  it('a book re-imported before the purge keeps its files and its circle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    window.localStorage.setItem('marge:doc-group:reimport-a', 'circle-3');
    backend.storage.purgeDocument = async (hash: string) => {
      backend.calls.push(`purge:${hash}`);
      // A re-import cleared the tombstone, so there was nothing to purge.
      return { purged: false, audio_paths: [], opfs_cts_path: null };
    };
    await mount();

    await act(async () => {
      await api!.removeBooks([book('reimport-a')]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNDO_TOAST_MS + 100);
    });
    await flush();

    expect(backend.calls).toEqual(['delete:reimport-a', 'purge:reimport-a']);
    expect(window.localStorage.getItem('marge:doc-group:reimport-a')).toBe('circle-3');
  });

  it('unmounting the shelf makes the pending removal final', async () => {
    await mount();
    await act(async () => {
      await api!.removeBooks([book('unmount-a')]);
    });

    const r = root!;
    root = null;
    await act(async () => r.unmount());
    await flush();

    expect(backend.calls).toEqual(['delete:unmount-a', 'purge:unmount-a', 'files:unmount-a:no-key']);
  });

  it('finishes removals left over from an earlier page load, and skips a re-imported one', async () => {
    window.localStorage.setItem('marge:doc-group:left-x', 'circle-x');
    window.localStorage.setItem('marge:doc-group:left-z', 'circle-z');
    backend.storage.listDeletedDocuments = async () => ['left-x', 'left-z'];
    backend.storage.purgeDocument = async (hash: string) => {
      backend.calls.push(`purge:${hash}`);
      return {
        purged: hash === 'left-x',
        audio_paths: [],
        opfs_cts_path: `/docs/${hash}.cts.json`,
      };
    };

    const finished = await finishPendingBookDeletions();

    expect(finished).toEqual(['left-x']);
    expect(backend.calls).toEqual(['purge:left-x', 'files:left-x:key', 'purge:left-z']);
    expect(window.localStorage.getItem('marge:doc-group:left-x')).toBeNull();
    expect(window.localStorage.getItem('marge:doc-group:left-z')).toBe('circle-z');
  });
});
