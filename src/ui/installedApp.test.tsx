// @vitest-environment happy-dom
/** The installed app opens on the shelf, and invites can be carried into it from the browser. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';

const backend = vi.hoisted(() => ({
  saveGroupKey: vi.fn(async (_input: unknown) => ({ ok: true })),
  putMember: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  getGroup: vi.fn(),
  docs: [] as unknown[],
}));

vi.mock('../workers/workerClient', () => {
  const table: Record<string, unknown> = {
    init: async () => ({ storageMode: 'opfs' }),
    listDocuments: async () => backend.docs,
    listDocumentsMissingMeta: async () => [],
    countVisibleAnnotationsByDoc: async () => ({}),
    listAllNotes: async () => [],
    listShelves: async () => [],
    listBookShelfMap: async () => ({}),
    listReadingRecords: async () => [],
    saveGroupKey: backend.saveGroupKey,
    onStatusChange: () => () => undefined,
  };
  const client = new Proxy(table, {
    get: (target, prop: string) => target[prop] ?? (async () => ({ ok: true })),
  });
  return {
    storageClient: client,
    mediaClient: client,
    broadcastBookDeleted: () => undefined,
    onBookDeleted: () => () => undefined,
  };
});

vi.mock('../workers/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workers/syncClient')>()),
  getMe: async () => null,
  getGroup: backend.getGroup,
  fetchGroupMembers: async () => [],
  putMember: backend.putMember,
  getProfile: () => ({ display_name: 'Ada', color: '#b45309' }),
}));

vi.mock('./ReaderView', () => ({ ReaderView: () => <p>Reader open</p> }));
vi.mock('./LandingPage', () => ({
  LandingPage: ({ onOpenLibrary }: { onOpenLibrary: () => void }) => (
    <div>
      <p>Marketing page</p>
      <button onClick={onOpenLibrary}>Open library</button>
    </div>
  ),
}));

import App from './App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = 'k'.repeat(43);
const DOC = {
  cts_hash: 'doc_a',
  title: 'Alpha Quest',
  opfs_cts_path: '/docs/doc_a.cts.json',
  total_blocks: 10,
  shingle_signature: [],
  created_at: 1_000,
  high_water_block: 0,
  high_water_offset: 0,
  progress_updated_at: 1_000,
  author: null,
  language: null,
  cover_asset_id: null,
  progress_pct: 0,
  finished_at: null,
  last_opened_at: null,
} as unknown as StoredDocumentWithProgress;

let root: Root;
let container: HTMLDivElement;

const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    (b.textContent ?? '').includes(label)
  );

async function until(ready: () => boolean) {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(ready()).toBe(true);
    },
    { timeout: 10_000, interval: 10 }
  );
}

async function click(target: HTMLElement | undefined) {
  expect(target).toBeTruthy();
  await act(async () => target!.click());
}

function setNavigator(key: string, value: unknown) {
  Object.defineProperty(window.navigator, key, { value, configurable: true });
}

async function open(
  path: string,
  { installed, state = null }: { installed: boolean; state?: unknown }
) {
  setNavigator('standalone', installed);
  window.history.replaceState(state, '', path);
  await act(async () => root.render(<App />));
}

async function pasteInvite(value: string) {
  setNavigator('clipboard', { readText: async () => value, writeText: async () => undefined });
  await until(() => Boolean(button('Join with an invite link')));
  await click(button('Join with an invite link'));
  await click(button('Paste invite link'));
}

beforeEach(() => {
  backend.docs = [];
  backend.saveGroupKey.mockClear();
  backend.putMember.mockClear();
  backend.getGroup.mockReset().mockResolvedValue({
    id: 'g1',
    mode: 'byo_epub',
    title: 'Alpha Quest',
    cts_hash: 'doc_a',
    shingle_signature: [],
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  for (const key of ['standalone', 'clipboard', 'maxTouchPoints']) {
    delete (window.navigator as unknown as Record<string, unknown>)[key];
  }
  window.history.replaceState(null, '', '/');
});

describe('the installed app', () => {
  it('opens on the marketing page in a browser', async () => {
    await open('/', { installed: false });
    await until(() => text().includes('Marketing page'));
  });

  // The reader's own shelf comes first in the app. Do not send launches to the welcome page.
  it.each(['/', '/#shelf'])('always opens on the shelf when launched at %s', async (path) => {
    await open(path, { installed: true });
    await until(() => text().includes('Your book club, inside the margins.'));
    expect(text()).not.toContain('Marketing page');
  });

  it('can still visit the welcome page from the wordmark, and come back', async () => {
    await open('/#shelf', { installed: true });
    await until(() => text().includes('Your book club, inside the margins.'));
    await click(
      document.querySelector<HTMLElement>('[aria-label="Back to the Marge landing page"]')!
    );
    await until(() => text().includes('Marketing page'));
    await click(button('Open library'));
    await until(() => text().includes('Your book club, inside the margins.'));
    await act(async () => {
      window.history.replaceState({ view: 'landing' }, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate', { state: { view: 'landing' } }));
    });
    await until(() => text().includes('Marketing page'));
  });

  it('stays on the shelf when it is reloaded there', async () => {
    await open('/#shelf', { installed: true, state: { view: 'shelf' } });
    await until(() => text().includes('Your book club'));
    expect(text()).not.toContain('Marketing page');
  });

  it.each([
    'shared=1',
    'edition=e1',
    'upgrade=circle&group=g1',
    'sponsor=g1',
    'paystack_ref=r1',
    `join=g1&t=tok#k=${KEY}`,
    `vault=v1#k=${KEY}`,
  ])(
    'goes straight to the shelf for ?%s',
    async (query) => {
      await open(`/?${query}`, { installed: true });
      await until(() => text().includes('Your book club'));
      expect(text()).not.toContain('Marketing page');
      expect(window.history.state).toEqual({ view: 'shelf' });
    }
  );

  it('joins from a pasted invite with its token and key', async () => {
    await open('/#shelf', { installed: true, state: { view: 'shelf' } });
    await until(() => text().includes('Your book club'));
    backend.docs = [DOC];
    act(() => root.unmount());
    root = createRoot(container);
    await open('/#shelf', { installed: true, state: { view: 'shelf' } });
    await until(() => text().includes('Alpha Quest'));
    await click(
      [...document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')].find((b) =>
        (b.textContent ?? '').includes('Import')
      )
    );
    await pasteInvite(`Read with me ${window.location.origin}/?join=g1&t=tok#k=${KEY}`);
    await until(() => Boolean(button('on Shelf')));
    await click(button('on Shelf'));
    await until(() => text().includes('Reader open'));

    expect(backend.putMember.mock.calls[0][0]).toBe('g1');
    expect(backend.putMember.mock.calls[0][3]).toBe('tok');
    expect(backend.saveGroupKey).toHaveBeenCalledWith({ group_id: 'g1', key_b64: KEY });
    expect(window.location.search).toBe('');
    expect(window.location.hash).toBe('#read/doc_a');
  });

  it('explains a paste that is not an invite, and stays on the shelf', async () => {
    await open('/#shelf', { installed: true, state: { view: 'shelf' } });
    await pasteInvite('see you at eight');
    await until(() => text().includes('does not look like a circle invite'));
    expect(backend.getGroup).not.toHaveBeenCalled();
  });

  it('leaves no trace of the invite in the address when it is closed', async () => {
    await open('/#shelf', { installed: true, state: { view: 'shelf' } });
    await pasteInvite(`${window.location.origin}/?join=g1&t=tok#k=${KEY}`);
    await until(() => text().includes('Join Reading Circle'));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(window.location.search + window.location.hash).toBe('');
  });
});

describe('an invite opened in a phone browser', () => {
  it('copies the whole invite for the app', async () => {
    const writeText = vi.fn(async (_value: string) => undefined);
    setNavigator('clipboard', { writeText });
    setNavigator('maxTouchPoints', 5);
    await open(`/?join=g1&t=tok#k=${KEY}`, { installed: false });
    await until(() => Boolean(button('Copy invite for the app')));
    await click(button('Copy invite for the app'));
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/?join=g1&t=tok#k=${KEY}`
    );
    expect(text()).toContain('Open Marge from your home screen');
  });

  it('does not offer the copy step inside the installed app', async () => {
    setNavigator('maxTouchPoints', 5);
    await open('/?join=g1', { installed: true });
    await until(() => text().includes('Drop EPUB'));
    expect(button('Copy invite for the app')).toBeUndefined();
  });
});
