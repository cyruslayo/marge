// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { setLastViewedNotesAt, setSavedGroupForDoc } from '../workers/syncClient';
import { type CircleMap, useLibraryCircles } from './useLibraryCircles';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Records sockets so a test can assert the library never opens one. */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  addEventListener(): void {}
  send(): void {}
  close(): void {}
}

function doc(hash: string, overrides: Partial<StoredDocumentWithProgress> = {}): StoredDocumentWithProgress {
  return {
    cts_hash: hash,
    title: `Book ${hash}`,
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
    ...overrides,
  } as StoredDocumentWithProgress;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('useLibraryCircles', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: { map: CircleMap | null };

  function Probe({ documents }: { documents: StoredDocumentWithProgress[] }) {
    latest = { map: useLibraryCircles(documents) };
    return null;
  }

  async function mount(documents: StoredDocumentWithProgress[]) {
    await act(async () => {
      root.render(createElement(Probe, { documents }));
    });
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem('marge:user-id', 'me-1');
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    latest = { map: null };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('gives the sample book a static circle of its seeded authors without a request', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);

    await mount([doc('sample-hash', { sample_id: 'glass-archipelago' })]);

    const circle = latest.map?.get('sample-hash');
    expect(circle).toBeDefined();
    expect(circle?.memberCount).toBe(2);
    expect(circle?.members.map((m) => m.name)).toEqual(['Clara', 'Marcus']);
    expect(circle?.othersOnline).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks on arrival, never on a timer, and again on a return after 15 minutes', async () => {
    vi.useFakeTimers();
    setSavedGroupForDoc('hash-a', 'circle-1');
    setLastViewedNotesAt('circle-1', 1000);
    let marker = 'm1';
    const answered = vi.fn(async (_input: string) =>
      jsonResponse({
        'circle-1': {
          member_count: 2,
          members: [{ user_id: 'u2', display_name: 'Ben', color: null, progress_pct: 30 }],
          online_user_ids: [],
          new_annotation_count: 4,
        },
      })
    );
    // Only what wakes the server is counted: Cloudflare answers for the marker by itself.
    const fetchMock = answered;
    vi.stubGlobal('fetch', async (input: string) =>
      String(input).endsWith('/news') ? jsonResponse({ marker }) : answered(input)
    );

    await mount([doc('hash-a')]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(String(fetchMock.mock.calls[0][0]))).toContain('since=circle-1:1000');
    expect(latest.map?.get('hash-a')?.newNotes).toBe(4);

    const comeBack = () =>
      act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    vi.advanceTimersByTime(14 * 60_000);
    await comeBack();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5 * 3_600_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Nothing new in the circle: the server sleeps on.
    await comeBack();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(latest.map?.get('hash-a')?.newNotes).toBe(4);
    marker = 'm2';
    vi.advanceTimersByTime(16 * 60_000);
    await comeBack();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Shown again at once from this device, without asking, even offline.
    await act(async () => root.unmount());
    root = createRoot(container);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount([doc('hash-a')]);
    expect(latest.map?.get('hash-a')?.memberCount).toBe(2);
    expect(latest.map?.get('hash-a')?.newNotes).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Having read the notes since then, they are no longer new.
    setLastViewedNotesAt('circle-1', Date.now());
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount([doc('hash-a')]);
    expect(latest.map?.get('hash-a')?.newNotes).toBe(0);
  });

  it('baselines a circle seen for the first time at zero new notes', async () => {
    setSavedGroupForDoc('hash-c', 'circle-3');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string) =>
        jsonResponse({
          'circle-3': { member_count: 2, members: [], online_user_ids: [], new_annotation_count: 9 },
        })
      )
    );

    await mount([doc('hash-c')]);

    expect(latest.map?.get('hash-c')?.newNotes).toBe(0);
    expect(window.localStorage.getItem('marge:notes-seen:circle-3')).not.toBeNull();
  });

  it('counts others online from the summary and never opens a socket', async () => {
    setSavedGroupForDoc('hash-b', 'circle-2');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string) =>
        jsonResponse({
          'circle-2': {
            member_count: 3,
            members: [],
            online_user_ids: ['u9', 'me-1'],
            new_annotation_count: 0,
          },
        })
      )
    );

    await mount([doc('hash-b')]);

    // The device's own id is not "someone else".
    expect(latest.map?.get('hash-b')?.othersOnline).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
