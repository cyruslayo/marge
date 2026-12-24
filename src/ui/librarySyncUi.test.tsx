// @vitest-environment happy-dom
/** What a signed-in reader sees: the question, books waiting in the account, and the controls. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryQuestion, LibrarySyncDeps, LibrarySyncState } from '../workers/librarySync';

const h = vi.hoisted(() => ({
  docs: [] as Array<Record<string, unknown>>,
  deps: null as unknown,
  engine: {} as Record<string, unknown>,
  me: null as unknown,
}));

vi.mock('../config/features', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config/features')>();
  return { ...real, FEATURES: { ...real.FEATURES, librarySync: true } };
});

vi.mock('../workers/librarySync', () => ({
  createLibrarySync: (deps: unknown) => {
    h.deps = deps;
    return h.engine;
  },
}));

vi.mock('../workers/workerClient', () => {
  const table: Record<string, unknown> = {
    init: async () => ({ storageMode: 'opfs' }),
    listDocuments: async () => h.docs,
    listDocumentsMissingMeta: async () => [],
    listDeletedDocuments: async () => [],
    countVisibleAnnotationsByDoc: async () => ({}),
    listAllNotes: async () => [],
    listShelves: async () => [],
    listBookShelfMap: async () => ({}),
    listReadingRecords: async () => [],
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

const ME = { user: { id: 'me', email: 'a@example.test' }, entitlements: { tier: 'free' } };
vi.mock('../workers/syncClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workers/syncClient')>()),
  getMe: async () => h.me,
  getCachedMe: () => h.me,
  getProfile: () => ({ display_name: 'Ada', color: '#b45309' }),
}));

vi.mock('./ReaderView', () => ({
  ReaderView: (p: { docMeta: { title: string }; pendingJump: { blockIndex: number } | null }) => (
    <p>
      Reading {p.docMeta.title} jump:{p.pendingJump?.blockIndex ?? 'none'}
    </p>
  ),
}));

import App from './App';
import { AuthSheet } from './AuthSheet';
import { BillingSheet } from './BillingSheet';
import { PrivacyClosingSection } from './PrivacyClosingSection';
import { UpgradeSheet } from './UpgradeSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function book(id: string, extra: Record<string, unknown> = {}) {
  return {
    cts_hash: id,
    title: `Book ${id}`,
    opfs_cts_path: `/docs/${id}.cts.json`,
    total_blocks: 100,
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
    ...extra,
  };
}
const cloudBook = (id: string, extra = {}) =>
  book(id, { package_id: `p_${id}`, package_bytes: 10, cover: null, ...extra });

function stateOf(patch: Partial<LibrarySyncState> = {}, shelf: object = {}): LibrarySyncState {
  return {
    phase: 'synced',
    account: { enabled: true, asked: true, last_synced_at: Date.now() },
    shelf: { cloud: [], removed: [], skipped: [], uploads_waiting: 0, problems: [], ...shelf },
    downloads: {},
    failed: {},
    uploading: null,
    ...patch,
  } as unknown as LibrarySyncState;
}

const deps = () => h.deps as LibrarySyncDeps;
let current: LibrarySyncState;
function show(state: LibrarySyncState) {
  current = state;
  return act(async () => deps().onState(state));
}

let root: Root;
let container: HTMLDivElement;
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    `${b.getAttribute('aria-label') ?? ''} ${b.textContent ?? ''}`.includes(label)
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
async function click(label: string) {
  await until(() => Boolean(button(label)));
  await act(async () => button(label)!.click());
}
async function start(question: LibraryQuestion | null) {
  h.engine = {
    open: vi.fn(async () => {}),
    question: vi.fn(async () => question),
    describe: vi.fn(async () => question),
    sync: vi.fn(async () => {}),
    exchangePlaces: vi.fn(async () => true),
    tick: vi.fn(async () => {}),
    stop: vi.fn(),
    state: () => current,
    turnOn: vi.fn(async () => {}),
    decline: vi.fn(async () => {}),
    turnOff: vi.fn(async () => {}),
    download: vi.fn(async () => true),
    putBack: vi.fn(async () => {}),
    addBook: vi.fn(async () => {}),
  };
  window.history.replaceState({ view: 'shelf' }, '', '/#shelf');
  await act(async () => root.render(<App />));
  await until(() => (h.engine.question as ReturnType<typeof vi.fn>).mock.calls.length > 0);
}

beforeEach(() => {
  h.docs = [];
  h.deps = null;
  h.me = ME;
  current = stateOf();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

const OWN = { cts_hash: 'own', title: 'Own', other_account: false };
const THEIRS = { cts_hash: 'theirs', title: 'Theirs', other_account: true };

describe('the question', () => {
  it('uploads nothing until the reader says yes, and leaves out another account’s books', async () => {
    await start({ existing: false, books: [OWN, THEIRS], unsettled: [] });
    await until(() => text().includes('Keep your books with you?'));
    expect(text()).toContain('1 book here belongs to another account and will not be added');
    expect(h.engine.turnOn).not.toHaveBeenCalled();
    expect(h.engine.sync).not.toHaveBeenCalled();
    await click('Turn on');
    expect((h.engine.turnOn as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe('add');
    await until(() => !text().includes('Keep your books with you?'));
  });

  it('remembers "Not now"', async () => {
    await start({ existing: false, books: [OWN], unsettled: [] });
    await click('Not now');
    expect(h.engine.decline).toHaveBeenCalledOnce();
    expect(h.engine.turnOn).not.toHaveBeenCalled();
  });

  it('joins without asking when this device has nothing of its own', async () => {
    await start({ existing: true, books: [], unsettled: [] });
    await until(() => (h.engine.turnOn as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(text()).not.toContain('Your library is here');
  });

  it('asks when it cannot tell yet whether a book is a circle host’s', async () => {
    await start({ existing: true, books: [], unsettled: ['maybe'] });
    await until(() => text().includes('1 book of its own'));
    expect(h.engine.turnOn).not.toHaveBeenCalled();
  });

  it('can keep this device’s books out of an existing library', async () => {
    await start({ existing: true, books: [OWN], unsettled: [] });
    await click('Keep it on this device only');
    expect((h.engine.turnOn as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe('keep');
  });

  it('stays open with an explanation when the answer fails', async () => {
    await start({ existing: false, books: [OWN], unsettled: [] });
    h.engine.turnOn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await click('Turn on');
    await until(() => text().includes('Check your connection'));
  });
});

describe('the landing page promise', () => {
  it('says plainly that Marge holds the key to synced books', async () => {
    await act(async () =>
      root.render(
        <PrivacyClosingSection
          bookCount={0}
          loadingSample={false}
          onOpenLibrary={() => {}}
          onTrySampleBook={async () => {}}
        />
      )
    );
    const promise = text().replace(/\s+/g, ' ');
    expect(promise).toContain('stay on your device unless you turn on library sync');
    expect(promise).toContain('We hold the key');
    expect(promise).toContain('we could technically open it. Your notes reach your circle');
    expect(promise).not.toContain('Your books stay on your device.');
  });
});

describe('promises about where books are kept', () => {
  it('leaves room for library sync on the billing and upgrade screens', async () => {
    for (const Sheet of [BillingSheet, UpgradeSheet]) {
      await act(async () => root.render(<Sheet open onClose={() => {}} me={null} />));
      const promise = text().replace(/\s+/g, ' ');
      expect(promise).toContain('books stay on this device unless you turn on library sync');
      expect(promise).not.toContain('EPUB');
    }
  });

  it('does not promise at sign-in that books never leave the device', async () => {
    await act(async () =>
      root.render(<AuthSheet open onClose={() => {}} me={null} onSignedIn={() => {}} onSignedOut={() => {}} />)
    );
    const promise = text().replace(/\s+/g, ' ');
    expect(promise).toContain('Your books stay on this device unless you turn on library sync.');
    expect(promise).not.toContain('never leave this device');
  });

  it('says a dropped book is kept with the account only once sync is on', async () => {
    const drag = () =>
      act(async () => {
        const event = new Event('dragover', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], items: [] } });
        document.querySelector('main')!.dispatchEvent(event);
      });
    await start(null);
    await drag();
    expect(text()).toContain('It stays on this device.');
    await show(stateOf());
    await drag();
    expect(text()).toContain('It is saved here and kept with your account.');
  });
});

describe('moving from the browser to the installed app', () => {
  const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const realUserAgent = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
  const setNavigator = (key: string, value: unknown) =>
    Object.defineProperty(window.navigator, key, { value, configurable: true });

  async function openAsGuest() {
    h.me = null;
    window.history.replaceState({ view: 'shelf' }, '', '/#shelf');
    await act(async () => root.render(<App />));
    await until(() => text().includes('Your book club, inside the margins.'));
  }

  afterEach(() => {
    delete (window.navigator as unknown as Record<string, unknown>).standalone;
    if (realUserAgent) Object.defineProperty(window.navigator, 'userAgent', realUserAgent);
    else delete (window.navigator as unknown as Record<string, unknown>).userAgent;
  });

  it('invites a signed-out reader to bring their books into the installed app', async () => {
    setNavigator('standalone', true);
    await openAsGuest();
    expect(text()).toContain('Already have books in Marge?');
    const signIn = [...document.querySelectorAll<HTMLButtonElement>('main button')].find(
      (b) => b.textContent === 'Sign in'
    );
    await act(async () => signIn!.click());
    await until(() => text().includes('Sign in to bring your books here'));
  });

  it('does not show that invitation in a browser tab, or once signed in', async () => {
    await openAsGuest();
    expect(text()).not.toContain('Already have books in Marge?');
    act(() => root.unmount());
    root = createRoot(container);
    h.me = ME;
    setNavigator('standalone', true);
    await start(null);
    expect(text()).not.toContain('Already have books in Marge?');
  });

  it('tells an iPhone reader to turn on sync before adding to the home screen', async () => {
    setNavigator('userAgent', IPHONE);
    await openAsGuest();
    expect(text()).toContain('sign in and turn on library sync first');
  });

  it('says the books will follow once sync is on', async () => {
    setNavigator('userAgent', IPHONE);
    await start(null);
    await show(stateOf());
    expect(text()).toContain('Sign in there and your books will follow');
    expect(text()).not.toContain('turn on library sync first');
  });
});

describe('books kept with the account', () => {
  it('shows on an otherwise empty shelf, and a tap downloads it without opening it', async () => {
    await start(null);
    await show(stateOf({}, { cloud: [cloudBook('far')] }));
    expect(text()).toContain('Book far');
    expect(text()).toContain('Tap to download');
    expect(text()).not.toContain('Your book club, inside the margins');
    h.engine.download = vi.fn(async () => {
      h.docs = [book('far')];
      deps().onState(stateOf());
      deps().onLibraryChanged();
      return true;
    });
    await click('Book far');
    await until(() => Boolean(button('Start reading')));
    expect(h.engine.download).toHaveBeenCalledExactlyOnceWith('far');
    expect(text()).toContain('Book far');
    expect(text()).not.toContain('Tap to download');
    expect(text()).not.toContain('Reading Book far');
    expect(window.location.hash).toBe('#shelf');
    await click('Start reading');
    await until(() => text().includes('Reading Book far'));
  });

  it('does not offer a book that is still uploading', async () => {
    await start(null);
    await show(stateOf({}, { cloud: [cloudBook('far', { package_id: null })] }));
    expect(text()).toContain('Still uploading from your other device');
    expect(button('Book far')!.disabled).toBe(true);
  });

  it('shows how a download is going, and why it stopped', async () => {
    await start(null);
    const shelf = { cloud: [cloudBook('far')] };
    await show(stateOf({ downloads: { far: 0.5 } }, shelf));
    expect(document.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('50');
    await show(stateOf({ failed: { far: 'The download stopped. Tap to carry on.' } }, shelf));
    expect(text()).toContain('Tap to carry on');
  });

  it('fetches the book being read by itself, and leaves the others', async () => {
    await start(null);
    await show(
      stateOf(
        {},
        { cloud: [cloudBook('old', { last_opened_at: 5_000 }), cloudBook('now', { last_opened_at: 9_000 })] }
      )
    );
    await until(() => (h.engine.download as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect((h.engine.download as ReturnType<typeof vi.fn>).mock.calls).toEqual([['now']]);
    expect(text()).not.toContain('Reading');
  });
});

describe('a place reached on another device', () => {
  it('is offered in the open book, never forced', async () => {
    h.docs = [book('a')];
    await start(null);
    await show(stateOf());
    await click('Start reading');
    await until(() => text().includes('Reading Book a'));
    await act(async () => deps().onElsewhere([{ cts_hash: 'other', block_index: 4 }]));
    expect(text()).not.toContain('Go there');
    await act(async () => deps().onElsewhere([{ cts_hash: 'a', block_index: 77 }]));
    expect(text()).toContain('jump:none');
    await click('Go there');
    expect(text()).toContain('jump:77');
    expect(text()).not.toContain('Go there');
  });
});

describe('the controls in Library & Storage', () => {
  it('puts back, adds and turns off', async () => {
    h.docs = [book('a')];
    await start(null);
    await show(
      stateOf(
        {},
        {
          removed: [{ cts_hash: 'gone', title: 'Gone' }],
          skipped: [
            { cts_hash: 'mine', title: 'Mine', reason: 'reader' },
            { cts_hash: 'host', title: 'Hosted', reason: 'circle' },
          ],
        }
      )
    );
    await click('Library info and settings');
    await until(() => text().includes('Library sync'));
    expect(text()).toContain('Synced just now');
    await click('Put back: Gone');
    expect(h.engine.putBack).toHaveBeenCalledWith('gone');
    await click('Add: Mine');
    expect(h.engine.addBook).toHaveBeenCalledWith('mine');
    expect(button('Add: Hosted')).toBeUndefined();

    await click('Turn off…');
    expect(text()).toContain('stay on this device either way');
    expect(h.engine.turnOff).not.toHaveBeenCalled();
    await click('Turn off here');
    expect(h.engine.turnOff).toHaveBeenCalledWith(false);
  });

  it.each([
    ['signin', 'Sign in again'],
    ['offline', 'Waiting for a connection'],
    ['full', 'library is full'],
    ['deleted', 'Your books here are safe'],
  ] as const)('explains %s', async (phase, words) => {
    h.docs = [book('a')];
    await start(null);
    await show(stateOf({ phase }));
    await click('Library info and settings');
    await until(() => text().includes(words));
  });
});
