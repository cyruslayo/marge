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

const requests = () =>
  vi
    .mocked(fetch)
    .mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url).split('?')[0]}`);
const count = (request: string) => requests().filter((r) => r === request).length;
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
  FakeWebSocket.all = [];
  outbox.rows = [];
  visibility = 'visible';
  answer = () => Response.json({ ok: true, annotations: [], members: [], latest_seq: 0 });
  options.onMemberRemoved.mockClear();
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => answer(url))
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

  it('sends the place once, when the reader leaves the app or closes the book', async () => {
    await show(3);
    await wait(1000);
    await show(10);
    await show(20);
    await turnTo('hidden');
    expect(count(PLACE)).toBe(2);
    await turnTo('visible');
    await turnTo('hidden');
    expect(count(PLACE)).toBe(2);
    await turnTo('visible');
    await show(30);
    await act(async () => root.render(null));
    expect(count(PLACE)).toBe(3);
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
    expect(count(PULL)).toBe(2);
    expect(outbox.rows).toEqual([]);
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
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).includes('/annotations?')) await slow;
      return answer(String(url));
    });
    await act(async () => void hook.syncNow());
    await write('a');
    await act(async () => void hook.syncNow());
    await act(async () => finish());
    await wait(31_000);
    expect(outbox.rows).toEqual([]);
  });

  it('fetches others’ notes at a new chapter or a return, but not more than every 15 minutes', async () => {
    await show(3);
    await wait(1000);
    await show(55);
    await wait(1000);
    await turnTo('hidden');
    await turnTo('visible');
    expect(count(PULL)).toBe(1);
    await wait(15 * MINUTE);
    expect(count(PULL)).toBe(1);
    await turnTo('hidden');
    await turnTo('visible');
    await wait(1000);
    expect(count(PULL)).toBe(2);
    await wait(15 * MINUTE);
    await show(3);
    await wait(1000);
    expect(count(PULL)).toBe(3);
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
