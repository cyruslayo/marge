// @vitest-environment happy-dom
/** The library toolbar: search, sort, filters, prefs, the "/" shortcut, and selection removal. */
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

function book(
  hash: string,
  overrides: Partial<StoredDocumentWithProgress> = {}
): StoredDocumentWithProgress {
  return {
    cts_hash: hash,
    title: `Book ${hash}`,
    opfs_cts_path: `/docs/${hash}.cts.json`,
    total_blocks: 10,
    shingle_signature: [],
    created_at: 1_000,
    high_water_block: 0,
    high_water_offset: 0,
    progress_updated_at: 1_000,
    author: null,
    language: null,
    cover_asset_id: null,
    progress_pct: null,
    finished_at: null,
    last_opened_at: null,
    ...overrides,
  };
}

// Recent order is C, B, A (C was read last). Title order is A, B, C.
const ALPHA = book('a', {
  title: 'Alpha Quest',
  author: 'Zed Writer',
  created_at: 1_000,
  progress_pct: 100,
});
const BETA = book('b', {
  title: 'Beta Tales',
  author: 'Amy Author',
  created_at: 2_000,
  progress_pct: 40,
});
const GAMMA = book('c', {
  title: 'Gamma Notes',
  author: 'Bob Scribe',
  created_at: 3_000,
  progress_pct: 0,
});
const DOCS = [GAMMA, ALPHA, BETA];

let root: Root | null = null;
let docs: StoredDocumentWithProgress[];

const flush = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

function mount(list: StoredDocumentWithProgress[] = DOCS) {
  docs = list;
  const host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  return act(async () => {
    root!.render(
      createElement(LibraryShelf, {
        documents: list,
        storageMode: 'opfs',
        storageReason: undefined,
        retrying: false,
        onRetryStorage: () => undefined,
        loading: false,
        onOpenBook: () => undefined,
        onShareBook: () => undefined,
        onDocumentsChanged: async () => docs,
      })
    );
  });
}

const titles = () =>
  Array.from(document.querySelectorAll('h3')).map((h) => h.textContent ?? '');

const buttonWithText = (text: string) =>
  Array.from(document.querySelectorAll('button')).find(
    (b) => (b.textContent ?? '').trim() === text
  ) ?? null;

const labelled = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

const viewButton = () => document.querySelector<HTMLButtonElement>('button[aria-label^="View:"]');

/** Opens the View menu and picks one sort, filter or layout option by its label. */
async function chooseView(label: string) {
  await click(viewButton());
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
    (b) => (b.textContent ?? '').startsWith(label)
  );
  await click(item ?? null);
}

/** Picks a plain action (not a sort, filter or layout choice) from the View menu. */
async function chooseViewAction(label: string) {
  await click(viewButton());
  const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (b) => b.textContent === label
  );
  await click(item ?? null);
}

const searchInput = () =>
  document.querySelector<HTMLInputElement>('input[type="search"]');

async function type(value: string) {
  const input = searchInput()!;
  await act(async () => {
    // React tracks the value itself, so the native setter is needed to fire onChange.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(el: Element | null) {
  if (!el) throw new Error('Element not found');
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function pressKey(target: EventTarget, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

beforeEach(() => {
  window.localStorage.clear();
  backend.calls = [];
  Object.assign(backend.storage, {
    listDocumentsMissingMeta: async () => [],
    listDocuments: async () => [],
    listDeletedDocuments: async () => [],
    searchLibrary: async () => [],
    upsertDocumentMeta: async () => ({ ok: true }),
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
      return { purged: true, audio_paths: [], opfs_cts_path: `/docs/${hash}.cts.json` };
    },
  });
  Object.assign(backend.media, {
    readCanonicalDocument: async () => ({}),
    deleteDocumentFiles: async () => ({ ok: true, failed: [] }),
  });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
  await flush();
});

describe('library toolbar', () => {
  it('shows the Continue Reading hero and the rest of the shelf on the default screen', async () => {
    await mount();
    expect(titles()).toEqual(['Gamma Notes', 'Beta Tales', 'Alpha Quest']);
    expect(document.body.textContent).toContain('Continue reading');
    expect(document.body.textContent).toContain('Your shelf 2');
  });

  it('narrows the visible titles as you search, matching title and author', async () => {
    await mount();
    await type('beta');
    expect(titles()).toEqual(['Beta Tales']);

    await type('zed');
    expect(titles()).toEqual(['Alpha Quest']);
    expect(document.body.textContent).toContain('1 result');
    // The hero is hidden while searching.
    expect(document.body.textContent).not.toContain('Continue reading');
  });

  it('shows only finished books when Finished is chosen in the View menu', async () => {
    await mount();
    await chooseView('Finished');
    expect(titles()).toEqual(['Alpha Quest']);
    expect(viewButton()!.getAttribute('aria-label')).toBe('View: Recently read, Finished, grid layout');
  });

  it('hides the View menu for a tiny library but keeps search', async () => {
    await mount([GAMMA]);
    expect(viewButton()).toBeNull();
    expect(searchInput()).not.toBeNull();
    expect(titles()).toEqual(['Gamma Notes']);
  });

  it('keeps the View menu in a tiny library while a saved filter is active', async () => {
    window.localStorage.setItem(
      'marge:library-prefs',
      JSON.stringify({ sort: 'recent', filter: 'finished', view: 'grid' })
    );
    await mount([GAMMA]);
    expect(titles()).toEqual([]);
    expect(viewButton()).not.toBeNull();
  });

  it('shows the drop overlay for files dragged over the page, but not for its own covers', async () => {
    await mount();
    const page = document.querySelector('main')!;
    const drag = (type: string) =>
      act(async () => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [] } });
        page.dispatchEvent(event);
      });
    await drag('dragover');
    expect(document.body.textContent).toContain('Drop it here to add it to your shelf');
    await drag('drop');
    expect(document.body.textContent).not.toContain('Drop it here');

    await drag('dragstart');
    await drag('dragover');
    expect(document.body.textContent).not.toContain('Drop it here');
  });

  it('keeps one search box and no separate full-text search button', async () => {
    await mount();
    expect(document.querySelectorAll('input[type="search"]')).toHaveLength(1);
    expect(labelled('Full-text search')).toBeNull();
    expect(buttonWithText('Find')).toBeNull();
  });

  it('offers one row to search the notes for the current query', async () => {
    await mount();
    expect(document.body.textContent).not.toContain('Search your notes for');
    await type('gam');
    expect(buttonWithText('Search your notes for “gam”')).not.toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).filter((b) =>
        (b.textContent ?? '').startsWith('Search your notes for')
      )
    ).toHaveLength(1);
  });

  it('opens the full-text notes search prefilled with the query from the notes row', async () => {
    await mount();
    await type('gam');
    await click(buttonWithText('Search your notes for “gam”'));
    let input: HTMLInputElement | null = null;
    for (let i = 0; i < 200 && !input; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      input = document.querySelector<HTMLInputElement>('input[aria-label="Search query"]');
    }
    expect(input).not.toBeNull();
    expect(input!.value).toBe('gam');
  });

  it('opens the Import menu with a book file item and a Kindle or Readwise item', async () => {
    await mount();
    const importButton = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')
    ).find((b) => (b.textContent ?? '').includes('Import'));
    await click(importButton ?? null);
    const menu = document.querySelector('[role="menu"][aria-label="Import"]');
    expect(menu).not.toBeNull();
    expect(
      Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((item) => item.textContent)
    ).toEqual(['Book file (EPUB, PDF, DOCX, Markdown)', 'Highlights from Kindle or Readwise']);
  });

  it('opens the shelf manager from Manage shelves in the View menu', async () => {
    await mount();
    await click(viewButton());
    const manage = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (b) => b.textContent === 'Manage shelves…'
    );
    await click(manage ?? null);
    expect(document.body.textContent).toContain('Group books your way');
  });

  it('reorders the books when the sort is changed to Title', async () => {
    await mount();
    await chooseView('Title');
    expect(titles()).toEqual(['Alpha Quest', 'Beta Tales', 'Gamma Notes']);
    expect(viewButton()!.getAttribute('aria-label')).toBe('View: Title, All, grid layout');
  });

  it('saves sort, filter and view to localStorage, but not the search text', async () => {
    await mount();
    await chooseView('Progress');
    await chooseView('In a circle');
    await chooseView('List');
    await type('gam');

    const saved = JSON.parse(window.localStorage.getItem('marge:library-prefs') ?? '{}');
    expect(saved).toEqual({ sort: 'progress', filter: 'in_circle', view: 'list' });
    expect(window.localStorage.getItem('marge:library-prefs')).not.toContain('gam');
  });

  it('restores saved prefs on mount', async () => {
    window.localStorage.setItem(
      'marge:library-prefs',
      JSON.stringify({ sort: 'title', filter: 'finished', view: 'list' })
    );
    await mount();
    expect(viewButton()!.getAttribute('aria-label')).toBe('View: Title, Finished, list layout');
    expect(titles()).toEqual(['Alpha Quest']);
  });

  it('focuses search on "/" and clears and blurs it on Escape', async () => {
    await mount();
    await pressKey(document.body, '/');
    expect(document.activeElement).toBe(searchInput());

    await type('beta');
    await pressKey(searchInput()!, 'Escape');
    expect(searchInput()!.value).toBe('');
    expect(document.activeElement).not.toBe(searchInput());
  });

  it('does not steal "/" while the user is already typing in an input', async () => {
    await mount();
    await type('x');
    const search = searchInput()!;
    search.focus();
    await pressKey(search, '/');
    // Still focused, and the "/" shortcut did not run its own focus call.
    expect(document.activeElement).toBe(search);
  });

  it('shows an empty state with a reset button when nothing matches', async () => {
    await mount();
    await type('zzz');
    expect(titles()).toEqual([]);
    expect(document.body.textContent).toContain('No books match “zzz”');

    await click(buttonWithText('Clear search & filters'));
    expect(searchInput()!.value).toBe('');
    expect(titles()).toEqual(['Gamma Notes', 'Beta Tales', 'Alpha Quest']);
  });

  it('resets the filter when the empty state button is pressed', async () => {
    await mount();
    await chooseView('Finished');
    await type('gamma');
    expect(titles()).toEqual([]);
    await click(buttonWithText('Clear search & filters'));
    expect(viewButton()!.getAttribute('aria-label')).toBe('View: Recently read, All, grid layout');
  });

  it('removes the selected books in select mode and leaves selection mode', async () => {
    await mount();
    await chooseViewAction('Select books…');
    const boxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(boxes()).toHaveLength(3);

    // Titles are ordered Gamma, Alpha, Beta in the default view.
    await click(boxes()[1]);
    await click(boxes()[2]);
    expect(document.body.textContent).toContain('2 selected');

    await click(buttonWithText('Remove'));
    await flush();

    expect(backend.calls).toContain('delete:a');
    expect(backend.calls).toContain('delete:b');
    expect(backend.calls).not.toContain('delete:c');
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
    expect(document.querySelector('[aria-label="Selection actions"]')).toBeNull();
  });

  it('leaves selection mode on Escape', async () => {
    await mount();
    await chooseViewAction('Select books…');
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
    await pressKey(document.body, 'Escape');
    expect(document.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('offers to install Marge once the browser prompts, and remembers dismissal', async () => {
    await mount();
    expect(document.body.textContent).not.toContain('Install Marge');

    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.defineProperty(event, 'prompt', { value: vi.fn(async () => undefined) });
    Object.defineProperty(event, 'userChoice', {
      value: Promise.resolve({ outcome: 'dismissed', platform: 'web' }),
    });
    await act(async () => {
      window.dispatchEvent(event);
    });

    expect(document.body.textContent).toContain('Install Marge');
    await click(labelled('Dismiss install prompt'));
    expect(document.body.textContent).not.toContain('Install Marge');
    expect(
      Number(window.localStorage.getItem('marge:install-dismissed'))
    ).toBeGreaterThan(0);
  });
});
