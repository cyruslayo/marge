// @vitest-environment happy-dom
/**
 * Recall search + From your margins sheets: keyword-first search,
 * smart-search consent/build/cancel/failure fallback with incremental
 * persistence, click routing, and resurface actions.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import type { RecallIndex } from '../core/recall/indexLifecycle';
import { RecallSearchSheet } from './RecallSearchSheet';
import { FromYourMarginsSheet } from './FromYourMarginsSheet';
import type { RecallCorpusEntry, RecallLocator } from './recallCorpus';
import type { RecallItem } from '../core/recall/types';
import {
  createMemoryRecallIndexAdapter,
  createRecallIndexStore,
} from './recallIndexStore';
import type { KeyValueStorageLike } from './recallPrefs';

vi.mock('../workers/workerClient', () => ({
  storageClient: {},
  mediaClient: {},
  broadcastBookDeleted: () => undefined,
  onBookDeleted: () => () => undefined,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function memoryStorage(): KeyValueStorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function doc(hash = 'doc-1'): StoredDocumentWithProgress {
  return {
    cts_hash: hash,
    title: 'Winter Journeys',
    opfs_cts_path: 'x.cts',
    total_blocks: 10,
    shingle_signature: [],
    created_at: 0,
    high_water_block: 0,
    high_water_offset: 0,
    progress_updated_at: 0,
    author: 'A. Reader',
    language: null,
    cover_asset_id: null,
    progress_pct: null,
    finished_at: null,
    last_opened_at: null,
  };
}

function entry(
  id: string,
  text: string,
  patch: { item?: Partial<RecallItem>; locator?: Partial<RecallLocator> } = {}
): RecallCorpusEntry {
  return {
    item: {
      id,
      kind: 'highlight',
      bookId: 'doc-1',
      bookTitle: 'Winter Journeys',
      chapter: 'Chapter 2',
      text,
      createdAt: 1_700_000_000_000,
      visibility: 'private',
      ...patch.item,
    },
    locator: {
      source: 'imported-highlight',
      docHash: 'doc-1',
      blockIndex: 3,
      recordId: 'rec-1',
      highlightId: id,
      ...patch.locator,
    },
  };
}

const WINTER = entry('item-winter', 'the winter light faded over the harbour');
const GARDEN = entry('item-garden', 'a garden of quilts and letters');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

async function until(predicate: () => boolean, label = 'condition', timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
  throw new Error(`Timed out waiting for ${label}. Page: ${container.textContent?.slice(0, 600)}`);
}

function text() {
  return container.textContent ?? '';
}

function buttonByTextmatch(pattern: RegExp): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => pattern.test(b.textContent ?? '')) as
    | HTMLButtonElement
    | undefined;
}

async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function searchInput(): HTMLInputElement {
  return container.querySelector('input[type="search"]') as HTMLInputElement;
}

function vectorEmbedder() {
  const calls: string[][] = [];
  return {
    calls,
    embedTexts: vi.fn(async (texts: readonly string[]) => {
      calls.push([...texts]);
      return texts.map(() => [1, 0, 0]);
    }),
  };
}

describe('RecallSearchSheet', () => {
  it('searches by keyword immediately, with no model', async () => {
    const embedder = vectorEmbedder();
    await render(
      <RecallSearchSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER, GARDEN]}
        embedder={embedder}
        storage={memoryStorage()}
        indexStore={createRecallIndexStore(createMemoryRecallIndexAdapter())}
      />
    );
    await until(() => text().includes('Keyword search'), 'keyword status');
    await typeInto(searchInput(), 'winter');
    await until(() => text().includes('winter light faded'), 'winter result');
    expect(embedder.embedTexts).not.toHaveBeenCalled();
    expect(text()).toContain('Matched: winter');
    expect(text()).toContain('Highlight');
  });

  it('routes a linked result to the caller and closes', async () => {
    const onOpenItem = vi.fn();
    const onClose = vi.fn();
    await render(
      <RecallSearchSheet
        open
        onClose={onClose}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER]}
        embedder={vectorEmbedder()}
        storage={memoryStorage()}
        indexStore={createRecallIndexStore(createMemoryRecallIndexAdapter())}
        onOpenItem={onOpenItem}
      />
    );
    await until(() => text().includes('passage'), 'corpus ready');
    await typeInto(searchInput(), 'winter');
    await until(() => text().includes('winter light'), 'result');
    const resultButton = buttonByTextmatch(/winter light faded/);
    expect(resultButton).toBeTruthy();
    await act(async () => resultButton!.click());
    expect(onOpenItem).toHaveBeenCalledTimes(1);
    expect(onOpenItem.mock.calls[0]![0].item.id).toBe('item-winter');
    expect(onClose).toHaveBeenCalled();
  });

  it('opens a capture in a readable detail card, never a dead end', async () => {
    const capture: RecallCorpusEntry = {
      item: {
        id: 'item-capture',
        kind: 'capture',
        bookTitle: 'Unsorted captures',
        text: 'a captured line about harbours at dawn',
        note: 'from the morning ferry',
        createdAt: 1_700_000_000_000,
      },
      locator: { source: 'imported-highlight', recordId: 'reading:unsorted', highlightId: 'cap-1' },
    };
    const onOpenItem = vi.fn();
    await render(
      <RecallSearchSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [capture]}
        embedder={vectorEmbedder()}
        storage={memoryStorage()}
        indexStore={createRecallIndexStore(createMemoryRecallIndexAdapter())}
        onOpenItem={onOpenItem}
      />
    );
    await until(() => text().includes('passage'), 'corpus ready');
    await typeInto(searchInput(), 'harbours');
    await until(() => text().includes('captured line'), 'capture result');
    await act(async () => buttonByTextmatch(/captured line/)!.click());
    await until(() => text().includes('from the morning ferry'), 'detail note');
    expect(container.querySelector('[aria-label="Passage details"]')).toBeTruthy();
    const openBtn = buttonByTextmatch(/Open in your notes/);
    expect(openBtn).toBeTruthy();
    await act(async () => openBtn!.click());
    expect(onOpenItem).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ id: 'item-capture' }) }));
  });

  it('enables smart search with consent, persists the index, and reuses it incrementally', async () => {
    const embedder = vectorEmbedder();
    const storage = memoryStorage();
    const store = createRecallIndexStore(createMemoryRecallIndexAdapter());
    const sheet = (
      <RecallSearchSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER, GARDEN]}
        embedder={embedder}
        storage={storage}
        indexStore={store}
      />
    );
    await render(sheet);
    await until(() => text().includes('Try smart search'), 'consent card');
    expect(text()).toContain('25 MB');
    await act(async () => buttonByTextmatch(/Enable smart search/)!.click());
    await until(() => text().includes('Smart search ready') || text().includes('Smart search ·'), 'smart ready');
    const stored: RecallIndex | null = await store.load('Xenova/all-MiniLM-L6-v2');
    expect(stored).not.toBeNull();
    expect(Object.keys(stored!.entries).sort()).toEqual(['item-garden', 'item-winter']);

    await typeInto(searchInput(), 'winter');
    await until(() => text().includes('Smart match') || text().includes('winter light'), 'smart results');

    // Reopen with the same store/prefs: unchanged corpus needs no re-embed.
    const buildCallsBefore = embedder.calls.filter((c) => c.length > 1).length;
    await act(async () => root.unmount());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await render(sheet);
    await until(() => text().includes('Smart search ready'), 'smart ready after reopen');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(embedder.calls.filter((c) => c.length > 1)).toHaveLength(buildCallsBefore);
  });

  it('falls back to keyword search when the model fails, with retry', async () => {
    const failing = {
      embedTexts: vi.fn(async () => {
        throw new Error('model download failed (offline)');
      }),
    };
    await render(
      <RecallSearchSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER]}
        embedder={failing}
        storage={memoryStorage()}
        indexStore={createRecallIndexStore(createMemoryRecallIndexAdapter())}
      />
    );
    await until(() => text().includes('Try smart search'), 'consent card');
    await act(async () => buttonByTextmatch(/Enable smart search/)!.click());
    await until(() => text().includes('smart search unavailable'), 'unavailable status');
    await typeInto(searchInput(), 'winter');
    await until(() => text().includes('winter light faded'), 'keyword result despite failure');
    expect(buttonByTextmatch(/Retry smart search/)).toBeTruthy();
  });

  it('cancels a build without persisting a partial index', async () => {
    const hanging = {
      embedTexts: vi.fn(
        (_texts: readonly string[], opts?: { signal?: AbortSignal }) =>
          new Promise<number[][]>((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      ),
    };
    const store = createRecallIndexStore(createMemoryRecallIndexAdapter());
    await render(
      <RecallSearchSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER, GARDEN]}
        embedder={hanging}
        storage={memoryStorage()}
        indexStore={store}
      />
    );
    await until(() => text().includes('Try smart search'), 'consent card');
    await act(async () => buttonByTextmatch(/Enable smart search/)!.click());
    await until(() => text().includes('Cancel build'), 'building state');
    await act(async () => buttonByTextmatch(/Cancel build/)!.click());
    await until(() => text().includes('cancelled'), 'cancelled state');
    expect(await store.load('Xenova/all-MiniLM-L6-v2')).toBeNull();
    // Keyword search still works after cancellation.
    await typeInto(searchInput(), 'winter');
    await until(() => text().includes('winter light faded'), 'keyword after cancel');
  });
});

describe('FromYourMarginsSheet', () => {
  it('shows passages on manual open (prefs default off) and persists dismiss/snooze', async () => {
    const storage = memoryStorage();
    const second = entry('item-second', 'a second passage about quiet gardens');
    await render(
      <FromYourMarginsSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER, second]}
        storage={storage}
      />
    );
    await until(() => text().includes('winter light faded'), 'first passage shown');
    expect(text()).toContain('Timed moments are off');

    const dismissButtons = [...container.querySelectorAll('button')].filter((b) =>
      (b.textContent ?? '').trim() === 'Dismiss'
    );
    await act(async () => dismissButtons[0]!.click());
    await until(
      () => !text().includes('winter light faded') || !text().includes('quiet gardens'),
      'one passage remains'
    );
    const raw = storage.map.get('marge:resurface:v1');
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { history: Array<Record<string, unknown>>; prefs: { enabled: boolean } };
    expect(parsed.prefs.enabled).toBe(false);
    expect(parsed.history.some((h) => h.dismissedAt !== undefined)).toBe(true);

    const snooze = buttonByTextmatch(/Snooze 7 days/);
    await act(async () => snooze!.click());
    await until(() => text().includes('Nothing to revisit'), 'all rested');
    const parsed2 = JSON.parse(storage.map.get('marge:resurface:v1')!) as {
      history: Array<Record<string, unknown>>;
    };
    expect(parsed2.history.some((h) => h.snoozedUntil !== undefined)).toBe(true);
  });

  it('excludes companion passages until the opt-in is turned on', async () => {
    const companion = entry('item-companion', 'a companion-only passage about estuaries', {
      item: { companion: true, kind: 'highlight' },
    });
    await render(
      <FromYourMarginsSheet
        open
        onClose={() => undefined}
        documents={[doc()]}
        userId="reader-me"
        loadCorpus={async () => [WINTER, companion]}
        storage={memoryStorage()}
      />
    );
    await until(() => text().includes('winter light faded'), 'own passage shown');
    expect(text()).not.toContain('companion-only passage');

    await act(async () => buttonByTextmatch(/Schedule settings/)!.click());
    const checkbox = container.querySelector(
      'input[aria-label="Include companion items"]'
    ) as HTMLInputElement;
    expect(checkbox).toBeTruthy();
    await act(async () => checkbox.click());
    await until(() => text().includes('companion-only passage'), 'companion shown after opt-in');
  });
});