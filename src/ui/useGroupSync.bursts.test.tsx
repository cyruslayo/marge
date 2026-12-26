// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Annotation, CanonicalDocument } from '../core/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const outbox = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('../workers/workerClient', () => {
  const known: Record<string, (input: never) => unknown> = {
    getSyncCursor: () => 0,
    getUpcomingVoicePrefetch: () => [],
    enqueueOutbox: (row: Record<string, unknown>) => outbox.rows.push({ ...row, attempts: 0 }),
    listDueOutbox: () => [...outbox.rows],
    ackOutbox: ({ id }: { id: string }) => {
      outbox.rows = outbox.rows.filter((row) => row.id !== id);
    },
  };
  const client = new Proxy(
    {},
    {
      get: (_t, name) =>
        name === 'then' ? undefined : async (input: never) => known[String(name)]?.(input) ?? null,
    }
  );
  return { storageClient: client, mediaClient: client, onBookDeleted: () => () => {} };
});

import { getSavedGroupForDoc, setSavedGroupForDoc } from '../workers/syncClient';
import { keptCircles, readVisit, rememberVisit } from './circleMemory';
import { useGroupSync } from './useGroupSync';

class FakeWebSocket {
  static readonly OPEN = 1;
  static all: FakeWebSocket[] = [];
  readyState = 0;
  listeners: Record<string, Array<(event: unknown) => void>> = {};
  constructor() {
    FakeWebSocket.all.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  send() {}
  open() {
    this.readyState = 1;
    this.listeners.open?.forEach((listener) => listener({}));
  }
  close() {
    this.readyState = 3;
    this.listeners.close?.forEach((listener) => listener({}));
  }
}

const MINUTE = 60_000;
const doc = {
  cts_hash: 'hash-a',
  title: 'A',
  total_blocks: 100,
  blocks: Array.from({ length: 100 }, (_, i) => ({
    block_index: i,
    chapter_index: Math.floor(i / 50),
    text: 'x',
  })),
  chapters: [],
};
const options = {
  doc: doc as unknown as CanonicalDocument,
  groupId: 'circle-1',
  userId: 'me',
  onAnnotationsUpdated: () => {},
  onHostFocus: () => {},
  onMemberRemoved: vi.fn(),
};

let hook: ReturnType<typeof useGroupSync>;
let root: Root;
let visibility: DocumentVisibilityState;
let answer: (url: string) => Response;
/** The Circle's marker at Cloudflare; null when it cannot be reached. */
let marker: string | null;

function Circle({ page, live }: { page: number; live: boolean }) {
  hook = useGroupSync({ ...options, highWaterBlock: page, live });
  return null;
}

const show = (page: number, live = false) =>
  act(async () => root.render(<Circle page={page} live={live} />));
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const turnTo = (state: DocumentVisibilityState) =>
  act(async () => {
    visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });

/** Everything that wakes the server. Asking for the marker does not. */
const requests = () => allRequests().filter((r) => r !== NEWS);
const allRequests = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).split('?')[0]}`);
const count = (request: string) => allRequests().filter((r) => r === request).length;
const NEWS = 'GET /api/groups/circle-1/news';
const PULL = 'GET /api/groups/circle-1/annotations';
const NOTE = 'POST /api/groups/circle-1/annotations';
const PLACE = 'POST /api/groups/circle-1/progress';

const note = (id: string) =>
  ({
    id,
    cts_hash: 'hash-a',
    type: 'text',
    signature: 'signed',
    created_at: 1,
    updated_at: 1,
    anchor: { exact: 'x' },
  }) as unknown as Annotation;
const write = (id: string) => act(async () => void (await hook.syncOutgoingAnnotation(note(id))));

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  FakeWebSocket.all = [];
  outbox.rows = [];
  visibility = 'visible';
  marker = 'm1';
  answer = () => Response.json({ ok: true, annotations: [], members: [], latest_seq: 0 });
  options.onMemberRemoved.mockClear();
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/news')) {
        return marker === null ? new Response('', { status: 404 }) : Response.json({ marker });
      }
      const response = answer(url);
      // Saving a note moves the marker, whoever wrote it.
      if (init?.method === 'POST' && response.ok && String(url).endsWith('/annotations')) {
        marker += '+';
      }
      return response;
    })
  );
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reading a Circle book', () => {
  it('syncs when it is opened, then leaves the server alone for as long as they read', async () => {
    await show(3);
    await wait(1000);
    expect(count(PULL)).toBe(1);
    expect(count(PLACE)).toBe(1);
    expect(hook.connectionStatus).toBe('connected');
    const before = requests().length;
    for (let page = 4; page < 44; page++) {
      await show(page);
      await wait(2 * MINUTE);
    }
    expect(requests()).toHaveLength(before);
    expect(FakeWebSocket.all).toEqual([]);
  });

  it('does not wake the server for a place alone more than twice a day', async () => {
    await show(3);
    await wait(1000);
    // Tonight's reading reaches friends tonight: the place sent on opening does not count.
    await show(20);
    await turnTo('hidden');
    expect(count(PLACE)).toBe(2);
    await turnTo('visible');
    await show(30);
    await turnTo('hidden');
    expect(count(PLACE)).toBe(2);
    await turnTo('visible');
    await wait(12 * 60 * MINUTE);
    await turnTo('hidden');
    const sent = count(PLACE);
    expect(sent).toBeGreaterThan(2);
    await turnTo('visible');
    await wait(12 * 60 * MINUTE);
    await turnTo('hidden');
    // The same place is not sent again by itself.
    expect(readVisit('circle-1').place?.block).toBe(30);
    expect(count(PLACE)).toBe(sent);
  });

  it('sends the place along with a note', async () => {
    await show(3);
    await wait(1000);
    await show(20);
    await write('a');
    await turnTo('hidden');
    expect(count(NOTE)).toBe(1);
    expect(count(PLACE)).toBe(2);
    expect(readVisit('circle-1').place?.block).toBe(20);
  });

  const reopen = async () => {
    await act(async () => root.render(null));
    vi.mocked(fetch).mockClear();
    await show(3);
    await wait(1000);
  };

  it('opens again without waking the server when nothing is new', async () => {
    await show(3);
    await wait(1000);
    await wait(60 * MINUTE);
    await reopen();
    expect(requests()).toEqual([]);
    expect(count(NEWS)).toBe(1);
    expect(hook.connectionStatus).toBe('connected');
  });

  it.each([
    ['a friend wrote', () => void (marker = 'm2')],
    ['the marker cannot be read', () => void (marker = null)],
    ['a day has passed', () => rememberVisit('circle-1', { at: Date.now() - 24 * 60 * MINUTE })],
    ['the device lost its notes', () => rememberVisit('circle-1', { cursor: 7 })],
    [
      'a note is waiting',
      () => void outbox.rows.push({ id: 'w', payload_json: '{}', op_type: 'delete', attempts: 0 }),
    ],
    [
      'the reader changed their name',
      () =>
        window.localStorage.setItem(
          'marge:profile',
          JSON.stringify({ display_name: 'Ada', color: '#B45309' })
        ),
    ],
  ])('syncs in full on opening when %s', async (_why, change) => {
    await show(3);
    await wait(1000);
    await act(async () => root.render(null));
    change();
    await reopen();
    expect(count(PULL)).toBeGreaterThan(0);
  });

  it('never sends a private note, or one from another circle, into this one', async () => {
    await show(3);
    await wait(1000);
    for (const group_id of ['local-circle', 'circle-0']) {
      const elsewhere = { ...note('p'), group_id };
      await act(async () => void (await hook.syncOutgoingAnnotation(elsewhere)));
      await act(async () => void (await hook.syncOutgoingDeletion(elsewhere)));
    }
    await turnTo('hidden');
    expect(outbox.rows).toEqual([]);
    expect(count(NOTE)).toBe(0);
  });

  it('keeps the margin of an archived circle, but not of one the reader was removed from', async () => {
    setSavedGroupForDoc('hash-a', 'circle-1');
    await show(3);
    await wait(1000);
    answer = () => Response.json({ error: 'Gone', code: 'CIRCLE_ARCHIVED' }, { status: 410 });
    await act(async () => void (await hook.syncNow()));
    expect(options.onMemberRemoved).toHaveBeenCalledWith('circle-1');
    expect(getSavedGroupForDoc('hash-a')).toBeNull();
    expect(keptCircles('hash-a')).toEqual(['circle-1']);
  });

  it('keeps notes on the device and sends those written together in one visit', async () => {
    await show(3);
    await wait(1000);
    await write('a');
    await wait(20_000);
    await write('b');
    await wait(20_000);
    expect(count(NOTE)).toBe(0);
    expect(outbox.rows).toHaveLength(2);
    await wait(10_000);
    expect(count(NOTE)).toBe(2);
    expect(outbox.rows).toEqual([]);
    // Their own notes are not news: reading on leaves the server asleep.
    const before = requests().length;
    for (let page = 4; page < 24; page++) {
      await show(page);
      await wait(MINUTE);
    }
    expect(requests()).toHaveLength(before);
  });

  it('sends a note at once when the reader leaves before its time', async () => {
    await show(3);
    await wait(1000);
    await write('a');
    await turnTo('hidden');
    expect(count(NOTE)).toBe(1);
    await wait(60 * MINUTE);
    expect(count(NOTE)).toBe(1);
  });

  it('tries a note again on return when it could not be sent on leaving', async () => {
    await show(3);
    await wait(1000);
    answer = () => Response.json({ error: 'Down' }, { status: 502 });
    await write('a');
    await turnTo('hidden');
    await wait(1000);
    expect(outbox.rows).toHaveLength(1);
    answer = () => Response.json({ ok: true, annotations: [], members: [], latest_seq: 0 });
    await turnTo('visible');
    await wait(1000);
    expect(outbox.rows).toEqual([]);
  });

  it('still sends a note written while another sync is under way', async () => {
    await show(3);
    await wait(1000);
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const normal = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes('/annotations?')) await slow;
      return normal(url, init);
    });
    await act(async () => void hook.syncNow());
    await write('a');
    await act(async () => void hook.syncNow());
    await act(async () => finish());
    await wait(31_000);
    expect(outbox.rows).toEqual([]);
  });

  it('brings a friend’s new highlight in while they read, before they reach it', async () => {
    await show(3);
    await wait(1000);
    await show(4);
    marker = 'm2';
    await show(5);
    await wait(2 * MINUTE);
    expect(count(PULL)).toBe(2);
    expect(count(NEWS)).toBeGreaterThan(1);
    // Once is enough.
    await show(6);
    await wait(10 * MINUTE);
    expect(count(PULL)).toBe(2);
  });

  it('asks for news at most every 2 minutes, and not at all when no page turns', async () => {
    await show(3);
    await wait(1000);
    const before = count(NEWS);
    for (let page = 4; page < 44; page++) {
      await show(page);
      await wait(15_000);
    }
    expect(count(NEWS) - before).toBeLessThanOrEqual(5);
    expect(count(NEWS) - before).toBeGreaterThanOrEqual(4);
    await wait(2 * MINUTE);
    const stopped = count(NEWS);
    await wait(5 * 60 * MINUTE);
    expect(count(NEWS)).toBe(stopped);
    expect(count(PULL)).toBe(1);
  });

  it('catches news that arrives during a sync at the next check', async () => {
    let finish = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const normal = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await normal(url, init);
      if (String(url).includes('/annotations?')) await slow;
      return response;
    });
    await show(3);
    await wait(1000);
    marker = 'm2';
    await act(async () => finish());
    await show(4);
    await wait(2 * MINUTE);
    expect(count(PULL)).toBe(2);
  });

  it('syncs on a return, and while reading without a marker, at most every 15 minutes', async () => {
    marker = null;
    await show(3);
    await wait(1000);
    await show(55);
    await turnTo('hidden');
    await turnTo('visible');
    await wait(5 * MINUTE);
    expect(count(PULL)).toBe(1);
    await wait(10 * MINUTE);
    expect(count(PULL)).toBe(1);
    await turnTo('hidden');
    await turnTo('visible');
    await wait(1000);
    expect(count(PULL)).toBe(2);
    await wait(15 * MINUTE);
    await show(56);
    await wait(1000);
    expect(count(PULL)).toBe(3);
  });

  it('does not go on asking a server in trouble because of news', async () => {
    await show(3);
    await wait(1000);
    marker = 'm2';
    answer = () => Response.json({ error: 'Down' }, { status: 502 });
    for (let page = 4; page < 64; page++) {
      await show(page);
      await wait(MINUTE);
    }
    expect(count(PULL)).toBeGreaterThan(1);
    expect(count(PULL)).toBeLessThanOrEqual(8);
  });

  it('keeps an unsent note, tries again later, and does not hammer the server', async () => {
    await show(3);
    await wait(1000);
    answer = () => Response.json({ error: 'Resting', code: 'SERVER_RESTING' }, { status: 503 });
    await write('a');
    await wait(31_000);
    expect(hook.connectionStatus).toBe('offline');
    const tried = count(NOTE);
    await wait(60_000);
    expect(count(NOTE)).toBe(tried);
    await wait(5 * 60 * MINUTE);
    expect(count(NOTE)).toBeLessThanOrEqual(tried + 4);
    expect(outbox.rows).toHaveLength(1);

    answer = () => Response.json({ ok: true, annotations: [], members: [], latest_seq: 0 });
    await turnTo('hidden');
    await turnTo('visible');
    await wait(1000);
    expect(outbox.rows).toEqual([]);
    expect(hook.connectionStatus).toBe('connected');
  });

  it('notices at the next sync that the reader was removed, without a live connection', async () => {
    await show(3);
    await wait(1000);
    answer = () => Response.json({ error: 'No', code: 'NOT_A_MEMBER' }, { status: 403 });
    await act(async () => void (await hook.syncNow()));
    expect(options.onMemberRemoved).toHaveBeenCalledWith('circle-1');
    expect(keptCircles('hash-a')).toEqual([]);
  });
});

it('gives up a live connection while the reader is away, and catches up on what they missed', async () => {
  await show(3, true);
  await wait(1000);
  expect(FakeWebSocket.all).toHaveLength(1);
  await act(async () => FakeWebSocket.all[0].open());
  const before = count(PULL);

  await wait(15 * MINUTE);
  expect(FakeWebSocket.all[0].readyState).toBe(3);
  await wait(60 * MINUTE);
  expect(FakeWebSocket.all).toHaveLength(1);
  expect(count(PULL)).toBe(before);

  await act(async () => void window.dispatchEvent(new Event('pointerdown')));
  expect(FakeWebSocket.all).toHaveLength(2);
  await act(async () => FakeWebSocket.all[1].open());
  await wait(1000);
  expect(count(PULL)).toBe(before + 1);
});
