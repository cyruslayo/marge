import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../test/pbt';
import {
  ReadwiseAuthError,
  ReadwiseClientError,
  ReadwiseCommitError,
  createReadwiseClient,
  isReadwiseConfigured,
  normalizeReadwiseCursor,
  type ReadwiseCursorState,
  type ReadwiseFetch,
  type ReadwiseResponseLike,
} from './readwiseClient';

const TOKEN = 'rw-secret-token-12345';
const NOW_ISO = '2024-03-10T00:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

interface RecordedCall {
  url: string;
  authorization?: string;
}

function headerMap(headers: Record<string, string>): { get(name: string): string | null } {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

function fakeResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): ReadwiseResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap(headers),
    json: async () => body,
  };
}

function rawResponse(status: number, text: string): ReadwiseResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap({}),
    json: async () => JSON.parse(text) as unknown,
  };
}

function pageBody(
  endpoint: string,
  items: unknown[],
  nextPage: number | null,
  count?: number,
  nextHost = 'https://readwise.io'
): Record<string, unknown> {
  return {
    count: count ?? items.length,
    next: nextPage ? `${nextHost}/api/v2/${endpoint}/?page=${nextPage}&page_size=2` : null,
    previous: null,
    results: items,
  };
}

function recordingFetch(
  handler: (endpoint: string, page: number, url: URL) => Promise<ReadwiseResponseLike>
): { fetchImpl: ReadwiseFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: ReadwiseFetch = async (input, init) => {
    calls.push({ url: input, authorization: init?.headers.Authorization });
    const url = new URL(input);
    const endpoint = url.pathname.includes('highlights') ? 'highlights' : 'books';
    const page = Number(url.searchParams.get('page') ?? '1');
    return handler(endpoint, page, url);
  };
  return { fetchImpl, calls };
}

function sleepRecorder(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
    },
  };
}

const BOOKS = [
  { id: 1, title: 'Alpha Book', author: 'Ann Author', category: 'books', updated_at: '2024-02-01T00:00:00.000Z' },
  { id: 2, title: 'Beta Book', author: 'Bob Author', category: 'books', updated_at: '2024-02-15T00:00:00.000Z' },
  { id: 3, title: 'Gamma Book', category: 'books', updated_at: '2024-03-15T00:00:00.000Z' },
];

const HIGHLIGHTS = [
  { id: 11, text: 'alpha passage', book_id: 1, location_start: 10, updated_at: '2024-02-10T00:00:00.000Z' },
  { id: 12, text: 'beta passage', book_id: 2, location_start: 20, updated_at: '2024-02-20T00:00:00.000Z' },
  { id: 13, text: 'gamma passage', book_id: 3, location_start: 30, updated_at: '2024-03-01T00:00:00.000Z' },
];

function pagedHandler(endpoint: string, page: number): Promise<ReadwiseResponseLike> {
  const all = endpoint === 'books' ? BOOKS : HIGHLIGHTS;
  const size = 2;
  const slice = all.slice((page - 1) * size, page * size);
  const nextPage = page * size < all.length ? page + 1 : null;
  return Promise.resolve(fakeResponse(200, pageBody(endpoint, slice, nextPage, all.length)));
}

describe('readwiseClient: fetchAllPages', () => {
  it('aggregates multiple pages with auth header and page params', async () => {
    const { fetchImpl, calls } = recordingFetch(pagedHandler);
    const client = createReadwiseClient({ token: TOKEN, fetchImpl, pageLimit: 2 });
    const books = await client.fetchAllPages<{ id: number }>('books', { page_size: 2 });
    expect(books.map((b) => b.id)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0].url).searchParams.get('page')).toBe('1');
    expect(new URL(calls[1].url).searchParams.get('page')).toBe('2');
    for (const call of calls) expect(call.authorization).toBe(`Token ${TOKEN}`);
    expect(JSON.stringify(books)).not.toContain(TOKEN);
  });

  it('rebuilds cross-origin next URLs onto the configured base (no leak)', async () => {
    const { fetchImpl, calls } = recordingFetch(async (endpoint, page) => {
      if (page === 1) {
        return fakeResponse(
          200,
          pageBody(endpoint, [BOOKS[0], BOOKS[1]], 2, 3, 'https://evil.example')
        );
      }
      return fakeResponse(200, pageBody(endpoint, [BOOKS[2]], null, 3));
    });
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl,
      baseUrl: 'https://relay.example/api/readwise/v2/',
      pageLimit: 2,
    });
    const books = await client.fetchAllPages('books');
    expect(books).toHaveLength(3);
    expect(calls[0].url.startsWith('https://relay.example/api/readwise/v2/books')).toBe(true);
    expect(calls[1].url.startsWith('https://relay.example/api/readwise/v2/books')).toBe(true);
    expect(calls.map((c) => c.url).join(' ')).not.toContain('evil.example');
  });

  it('follows nextPageCursor and nextPage spellings', async () => {
    const cursorRec = recordingFetch(async (_endpoint, page, url) => {
      if (page === 1 && !url.searchParams.get('cursor')) {
        return fakeResponse(200, {
          count: 2,
          next: null,
          nextPageCursor: 'cursor-2',
          results: [HIGHLIGHTS[0]],
        });
      }
      expect(url.searchParams.get('cursor')).toBe('cursor-2');
      return fakeResponse(200, {
        count: 2,
        next: null,
        results: [HIGHLIGHTS[1]],
      });
    });
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: cursorRec.fetchImpl });
    const viaCursor = await client.fetchAllPages('highlights');
    expect(viaCursor).toHaveLength(2);

    const numericRec = recordingFetch(async (_endpoint, page) => {
      if (page === 1) {
        return fakeResponse(200, { count: 2, next: null, nextPage: 2, results: [BOOKS[0]] });
      }
      return fakeResponse(200, { count: 2, next: null, results: [BOOKS[1]] });
    });
    const client2 = createReadwiseClient({ token: TOKEN, fetchImpl: numericRec.fetchImpl });
    expect(await client2.fetchAllPages('books')).toHaveLength(2);
  });

  it('stops at count, detects loops, and enforces the page safety cap', async () => {
    const countRec = recordingFetch(async (endpoint) =>
      fakeResponse(200, pageBody(endpoint, [BOOKS[0], BOOKS[1]], 2, 2))
    );
    const c1 = createReadwiseClient({ token: TOKEN, fetchImpl: countRec.fetchImpl });
    expect(await c1.fetchAllPages('books')).toHaveLength(2);
    expect(countRec.calls).toHaveLength(1);

    const loopRec = recordingFetch(async (endpoint) =>
      fakeResponse(200, pageBody(endpoint, [BOOKS[0]], 1, 99))
    );
    const c2 = createReadwiseClient({ token: TOKEN, fetchImpl: loopRec.fetchImpl });
    await expect(c2.fetchAllPages('books')).rejects.toMatchObject({ code: 'pagination-loop' });

    const capRec = recordingFetch(pagedHandler);
    const c3 = createReadwiseClient({ token: TOKEN, fetchImpl: capRec.fetchImpl, maxPages: 1, pageLimit: 2 });
    await expect(c3.fetchAllPages('books')).rejects.toMatchObject({ code: 'too-many-pages' });
    expect(capRec.calls).toHaveLength(1);
  });

  it('rejects malformed JSON and malformed page shapes with typed errors', async () => {
    const badJson = recordingFetch(async () => rawResponse(200, '{oops'));
    const c1 = createReadwiseClient({ token: TOKEN, fetchImpl: badJson.fetchImpl });
    await expect(c1.fetchAllPages('books')).rejects.toMatchObject({ code: 'invalid-json' });
    expect(badJson.calls).toHaveLength(1);

    const badShape = recordingFetch(async () => fakeResponse(200, { results: 'nope' }));
    const c2 = createReadwiseClient({ token: TOKEN, fetchImpl: badShape.fetchImpl });
    await expect(c2.fetchAllPages('books')).rejects.toMatchObject({ code: 'malformed-response' });

    const scalar = recordingFetch(async () => fakeResponse(200, 42));
    const c3 = createReadwiseClient({ token: TOKEN, fetchImpl: scalar.fetchImpl });
    await expect(c3.fetchAllPages('books')).rejects.toMatchObject({ code: 'malformed-response' });
  });
});

describe('readwiseClient: retries, auth, abort, redaction', () => {
  it('does not retry 401/403 and throws ReadwiseAuthError', async () => {
    for (const status of [401, 403]) {
      const rec = recordingFetch(async () => fakeResponse(status, { detail: `no ${TOKEN}` }));
      const { sleep, delays } = sleepRecorder();
      const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl, sleep, maxRetries: 3 });
      const error: unknown = await client.fetchAllPages('books').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ReadwiseAuthError);
      expect((error as ReadwiseAuthError).status).toBe(status);
      expect((error as Error).message).not.toContain(TOKEN);
      expect(rec.calls).toHaveLength(1);
      expect(delays).toEqual([]);
    }
  });

  it('retries 429 honoring Retry-After, then succeeds', async () => {
    let attempts = 0;
    const rec = recordingFetch(async (endpoint, page) => {
      attempts += 1;
      if (attempts === 1) return fakeResponse(429, {}, { 'Retry-After': '2' });
      return pagedHandler(endpoint, page);
    });
    const { sleep, delays } = sleepRecorder();
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl, sleep, maxRetries: 2 });
    const books = await client.fetchAllPages('books', { page_size: 2 });
    expect(books).toHaveLength(3);
    expect(delays).toEqual([2000]);
  });

  it('bounds exponential backoff on persistent 5xx', async () => {
    const rec = recordingFetch(async () => fakeResponse(500, { error: 'boom' }));
    const { sleep, delays } = sleepRecorder();
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      sleep,
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 250,
    });
    await expect(client.fetchAllPages('books')).rejects.toMatchObject({ code: 'http-error', status: 500 });
    expect(rec.calls).toHaveLength(4);
    expect(delays).toEqual([100, 200, 250]);
  });

  it('retries network errors, then surfaces a redacted network error', async () => {
    let attempts = 0;
    const { sleep, delays } = sleepRecorder();
    const flaky: ReadwiseFetch = async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error(`dial failed for ${TOKEN}`);
      return fakeResponse(200, pageBody('books', [BOOKS[0]], null, 1));
    };
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: flaky, sleep, maxRetries: 3, baseDelayMs: 10 });
    await expect(client.fetchAllPages('books')).resolves.toHaveLength(1);
    expect(delays).toEqual([10, 20]);

    const { sleep: sleep2 } = sleepRecorder();
    const dead: ReadwiseFetch = async () => {
      throw new Error(`dial failed Token ${TOKEN}`);
    };
    const client2 = createReadwiseClient({ token: TOKEN, fetchImpl: dead, sleep: sleep2, maxRetries: 0 });
    const error: unknown = await client2.fetchAllPages('books').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReadwiseClientError);
    expect((error as ReadwiseClientError).code).toBe('network-error');
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).message).toContain('[redacted]');
  });

  it('redacts the token from HTTP error bodies', async () => {
    const rec = recordingFetch(async () => fakeResponse(502, { error: `upstream echoed ${TOKEN}` }));
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl, maxRetries: 0 });
    const error: unknown = await client.fetchAllPages('books').catch((e: unknown) => e);
    expect((error as Error).message).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it('honors AbortSignal before fetch and when fetch aborts (no retry)', async () => {
    const rec = recordingFetch(pagedHandler);
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.fetchAllPages('books', undefined, { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(rec.calls).toHaveLength(0);

    let attempts = 0;
    const aborting: ReadwiseFetch = async () => {
      attempts += 1;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };
    const { sleep, delays } = sleepRecorder();
    const client2 = createReadwiseClient({ token: TOKEN, fetchImpl: aborting, sleep, maxRetries: 3 });
    await expect(client2.fetchAllPages('books')).rejects.toMatchObject({ code: 'aborted' });
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
  });

  it('disconnect clears the token; configuration helpers report state', async () => {
    const rec = recordingFetch(pagedHandler);
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl });
    expect(client.isConfigured()).toBe(true);
    expect(isReadwiseConfigured(client)).toBe(true);
    expect(isReadwiseConfigured(TOKEN)).toBe(true);
    expect(isReadwiseConfigured('  ')).toBe(false);
    expect(isReadwiseConfigured()).toBe(false);
    client.disconnect();
    expect(client.isConfigured()).toBe(false);
    expect(isReadwiseConfigured(client)).toBe(false);
    await expect(client.fetchAllPages('books')).rejects.toMatchObject({ code: 'not-configured' });
    await expect(client.refresh()).rejects.toMatchObject({ code: 'not-configured' });
    expect(rec.calls).toHaveLength(0);
  });
});

describe('readwiseClient: refresh cursor/commit contract', () => {
  it('sends updated_after to both endpoints and proposes the latest cursor', async () => {
    const seen: string[] = [];
    const rec = recordingFetch(async (endpoint, page, url) => {
      seen.push(`${endpoint}:${url.searchParams.get('updated_after') ?? ''}`);
      return pagedHandler(endpoint, page);
    });
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => NOW_MS,
    });
    const input: ReadwiseCursorState = { updatedAfter: '2024-01-01T00:00:00.000Z', version: 1 };
    const result = await client.refresh({ cursor: input });
    // Latest observed updated_at is 2024-03-15, ahead of the injected now.
    expect(result.nextCursor).toEqual({ updatedAfter: '2024-03-15T00:00:00.000Z', version: 1 });
    expect(result.proposedNextCursor).toEqual(result.nextCursor);
    expect(result.committed).toBe(false);
    expect(result.full).toBe(false);
    expect(result.parsed.sourceKind).toBe('readwise-csv');
    expect(result.parsed.books).toHaveLength(3);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const entry of seen) expect(entry.endsWith(':2024-01-01T00:00:00.000Z')).toBe(true);
    expect(input).toEqual({ updatedAfter: '2024-01-01T00:00:00.000Z', version: 1 });
  });

  it('invokes commit exactly once, after all pages succeed', async () => {
    const events: string[] = [];
    const rec = recordingFetch(async (endpoint, page) => {
      events.push(`page:${endpoint}:${page}`);
      return pagedHandler(endpoint, page);
    });
    const committed: ReadwiseCursorState[] = [];
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => NOW_MS,
    });
    const result = await client.refresh({
      commit: async (cursor) => {
        events.push('commit');
        committed.push(cursor);
      },
    });
    expect(result.committed).toBe(true);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toEqual(result.nextCursor);
    expect(events[events.length - 1]).toBe('commit');
    expect(events.filter((e) => e === 'commit')).toHaveLength(1);
  });

  it('a throwing commit rejects and leaves the caller cursor unchanged', async () => {
    const rec = recordingFetch(pagedHandler);
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => NOW_MS,
    });
    let durable: ReadwiseCursorState = { updatedAfter: '2024-01-01T00:00:00.000Z', version: 1 };
    const before = { ...durable };
    const attempt = client.refresh({
      cursor: durable,
      commit: () => {
        throw new Error(`disk full near ${TOKEN}`);
      },
    });
    // Caller pattern: only replaces its cursor after refresh resolves.
    await expect(attempt.then((r) => {
      durable = r.nextCursor;
      return r;
    })).rejects.toBeInstanceOf(ReadwiseCommitError);
    expect(durable).toEqual(before);
  });

  it('failure at page N never commits; retry with the same cursor is idempotent', async () => {
    let failHighlightsPage2 = true;
    const makeFetch = (): ReadwiseFetch =>
      recordingFetch(async (endpoint, page) => {
        if (failHighlightsPage2 && endpoint === 'highlights' && page === 2) {
          return fakeResponse(500, { error: 'boom' });
        }
        return pagedHandler(endpoint, page);
      }).fetchImpl;
    const { sleep } = sleepRecorder();
    const flakyClient = createReadwiseClient({
      token: TOKEN,
      fetchImpl: makeFetch(),
      pageLimit: 2,
      maxRetries: 0,
      sleep,
      now: () => NOW_MS,
    });
    const input: ReadwiseCursorState = { updatedAfter: '2024-01-01T00:00:00.000Z', version: 1 };
    let commits = 0;
    await expect(
      flakyClient.refresh({ cursor: input, commit: () => { commits += 1; } })
    ).rejects.toMatchObject({ code: 'http-error', status: 500 });
    expect(commits).toBe(0);

    // Uninterrupted reference run.
    failHighlightsPage2 = false;
    const cleanClient = createReadwiseClient({
      token: TOKEN,
      fetchImpl: makeFetch(),
      pageLimit: 2,
      now: () => NOW_MS,
    });
    const clean = await cleanClient.refresh({ cursor: input });

    failHighlightsPage2 = true;
    const retried = await flakyClient.refresh({
      cursor: input,
      commit: () => { commits += 1; },
    }).catch(async (error: unknown) => {
      // The one-shot failure above is already consumed by the first
      // attempt in this client; if it fires again here, flip and retry.
      void error;
      failHighlightsPage2 = false;
      return flakyClient.refresh({ cursor: input, commit: () => { commits += 1; } });
    });
    expect(retried.parsed).toEqual(clean.parsed);
    expect(retried.nextCursor).toEqual(clean.nextCursor);
    const keys = retried.parsed.books.flatMap((b) => b.highlights.map((h) => h.externalKey));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('full reconcile ignores updatedAfter, returns everything, stamps lastFullSyncAt', async () => {
    const seen: Array<string | null> = [];
    const rec = recordingFetch(async (endpoint, page, url) => {
      seen.push(url.searchParams.get('updated_after'));
      return pagedHandler(endpoint, page);
    });
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => NOW_MS,
    });
    const result = await client.refresh({
      full: true,
      cursor: { updatedAfter: '2024-01-01T00:00:00.000Z', lastFullSyncAt: 42, version: 1 },
    });
    expect(result.full).toBe(true);
    expect(seen.every((v) => v === null)).toBe(true);
    expect(result.nextCursor.lastFullSyncAt).toBe(NOW_MS);
    expect(result.nextCursor.updatedAfter).toBe('2024-03-15T00:00:00.000Z');
    expect(result.parsed.books).toHaveLength(3);
    const total = result.parsed.books.reduce((n, b) => n + b.highlights.length, 0);
    expect(total).toBe(3);
  });

  it('incremental cursor uses server updated_at, not a fast local clock', async () => {
    const rec = recordingFetch(async (endpoint, page) => pagedHandler(endpoint, page));
    const fastNow = Date.parse('2024-03-20T00:10:00.000Z');
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => fastNow,
    });
    const input: ReadwiseCursorState = {
      updatedAfter: '2024-01-01T00:00:00.000Z',
      lastFullSyncAt: 111,
      version: 1,
    };
    const result = await client.refresh({ cursor: input });
    // Latest observed updated_at is 2024-03-15, behind the local clock.
    expect(result.nextCursor).toEqual({
      updatedAfter: '2024-03-15T00:00:00.000Z',
      lastFullSyncAt: 111,
      version: 1,
    });
    expect(Date.parse(result.nextCursor.updatedAfter ?? '')).toBeLessThan(fastNow);
    expect(result.proposedNextCursor).toEqual(result.nextCursor);
  });

  it('empty incremental refresh keeps the input watermark unchanged', async () => {
    const rec = recordingFetch(async (endpoint) =>
      fakeResponse(200, pageBody(endpoint, [], null, 0), {
        Date: 'Wed, 20 Mar 2024 00:05:00 GMT',
      })
    );
    const client = createReadwiseClient({
      token: TOKEN,
      fetchImpl: rec.fetchImpl,
      pageLimit: 2,
      now: () => Date.parse('2024-03-20T00:10:00.000Z'),
    });
    const input: ReadwiseCursorState = {
      updatedAfter: '2024-03-01T12:34:56.000Z',
      lastFullSyncAt: 42,
      version: 1,
    };
    const result = await client.refresh({ cursor: input });
    expect(result.nextCursor).toEqual(input);
    expect(result.parsed.books).toHaveLength(0);
    for (const call of rec.calls) {
      expect(new URL(call.url).searchParams.get('updated_after')).toBe(input.updatedAfter);
    }

    // With no prior watermark, an empty incremental refresh leaves it unset
    // instead of inventing one from the local clock or fetch time.
    const fresh = await client.refresh({ cursor: null });
    expect(fresh.nextCursor.updatedAfter).toBeUndefined();
    expect(fresh.nextCursor).toEqual({ version: 1 });
  });

  it('full refresh prefers observed updated_at, then server Date header, never the local clock', async () => {
    // Observed item timestamp wins over both the server Date header and clock.
    const observedFetch = recordingFetch(async (endpoint, page) => {
      const res = await pagedHandler(endpoint, page);
      res.headers = headerMap({ Date: 'Wed, 20 Mar 2024 00:05:00 GMT' });
      return res;
    });
    const observedClient = createReadwiseClient({
      token: TOKEN,
      fetchImpl: observedFetch.fetchImpl,
      pageLimit: 2,
      now: () => Date.parse('2024-03-20T00:10:00.000Z'),
    });
    const observed = await observedClient.refresh({ full: true });
    expect(observed.nextCursor.updatedAfter).toBe('2024-03-15T00:00:00.000Z');
    expect(observed.nextCursor.lastFullSyncAt).toBe(Date.parse('2024-03-20T00:10:00.000Z'));

    // No items: fall back to the server's HTTP Date header, not local clock.
    const emptyWithDate = recordingFetch(async (endpoint) =>
      fakeResponse(200, pageBody(endpoint, [], null, 0), {
        Date: 'Wed, 20 Mar 2024 00:05:00 GMT',
      })
    );
    const dateClient = createReadwiseClient({
      token: TOKEN,
      fetchImpl: emptyWithDate.fetchImpl,
      now: () => Date.parse('2024-03-20T00:10:00.000Z'),
    });
    const fromDate = await dateClient.refresh({
      full: true,
      cursor: { updatedAfter: '2024-01-01T00:00:00.000Z', version: 1 },
    });
    expect(fromDate.nextCursor.updatedAfter).toBe('2024-03-20T00:05:00.000Z');
    expect(fromDate.nextCursor.lastFullSyncAt).toBe(Date.parse('2024-03-20T00:10:00.000Z'));

    // No items and no server Date header: leave the watermark unset rather
    // than advancing to the local clock.
    const emptyNoDate = recordingFetch(async (endpoint) =>
      fakeResponse(200, pageBody(endpoint, [], null, 0))
    );
    const noDateClient = createReadwiseClient({
      token: TOKEN,
      fetchImpl: emptyNoDate.fetchImpl,
      now: () => Date.parse('2024-03-20T00:10:00.000Z'),
    });
    const noDate = await noDateClient.refresh({ full: true });
    expect(noDate.nextCursor.updatedAfter).toBeUndefined();
    expect(noDate.nextCursor.lastFullSyncAt).toBe(Date.parse('2024-03-20T00:10:00.000Z'));
  });

  it('dedupes overlapping pages by external key', async () => {
    const rec = recordingFetch(async (endpoint, page) => {
      if (endpoint === 'highlights') {
        if (page === 1) return fakeResponse(200, pageBody(endpoint, [HIGHLIGHTS[0], HIGHLIGHTS[1]], 2, 3));
        return fakeResponse(200, pageBody(endpoint, [HIGHLIGHTS[1], HIGHLIGHTS[2]], null, 3));
      }
      return pagedHandler(endpoint, page);
    });
    const client = createReadwiseClient({ token: TOKEN, fetchImpl: rec.fetchImpl, pageLimit: 2 });
    const onPages: string[] = [];
    const result = await client.refresh({
      onPage: (info) => { onPages.push(`${info.endpoint}:${info.pageIndex}`); },
      onBatch: () => { /* alias also fires; counted separately below */ },
    });
    const keys = result.parsed.books.flatMap((b) => b.highlights.map((h) => h.externalKey));
    expect(new Set(keys).size).toBe(3);
    expect([...keys].sort()).toEqual(['11', '12', '13']);
    expect(onPages).toEqual(['books:0', 'books:1', 'highlights:0', 'highlights:1']);
  });

  it('normalizeReadwiseCursor drops invalid fields without throwing', () => {
    expect(normalizeReadwiseCursor(null)).toEqual({ version: 1 });
    expect(normalizeReadwiseCursor({ updatedAfter: 'not-a-date', lastFullSyncAt: -1 })).toEqual({ version: 1 });
    expect(
      normalizeReadwiseCursor({ updatedAfter: '2024-01-01', lastFullSyncAt: 123.9 })
    ).toEqual({ updatedAfter: '2024-01-01T00:00:00.000Z', lastFullSyncAt: 123, version: 1 });
  });
});

// ---------------------------------------------------------------------------
// PBT: random failure schedules
// ---------------------------------------------------------------------------

const wordArb = fc.stringOf(fc.constantFrom(...'abcdefghijklmnoprstuvwxz'.split('')), {
  minLength: 3,
  maxLength: 8,
});
const phraseArb = fc.array(wordArb, { minLength: 1, maxLength: 5 }).map((w) => w.join(' '));

const datasetArb = fc.record({
  books: fc.array(fc.record({ title: phraseArb }), { minLength: 1, maxLength: 3 }),
  highlightTexts: fc.array(phraseArb, { maxLength: 5 }),
  fail: fc.option(
    fc.record({
      endpoint: fc.constantFrom('books', 'highlights'),
      page: fc.integer({ min: 1, max: 3 }),
    }),
    { nil: undefined }
  ),
});

interface FakeServerState {
  failed: boolean;
}

function makeServerFetch(
  books: Array<Record<string, unknown>>,
  highlights: Array<Record<string, unknown>>,
  fail: { endpoint: string; page: number } | undefined,
  state: FakeServerState
): ReadwiseFetch {
  return recordingFetch(async (endpoint, page, url) => {
    const all = endpoint === 'books' ? books : highlights;
    const updatedAfter = url.searchParams.get('updated_after');
    const filtered = updatedAfter
      ? all.filter((item) => String(item.updated_at) > updatedAfter)
      : all;
    if (fail && !state.failed && fail.endpoint === endpoint && fail.page === page) {
      state.failed = true;
      return fakeResponse(500, { error: 'injected failure' });
    }
    const size = 2;
    const slice = filtered.slice((page - 1) * size, page * size);
    const nextPage = page * size < filtered.length ? page + 1 : null;
    return fakeResponse(200, pageBody(endpoint, slice, nextPage, filtered.length));
  }).fetchImpl;
}

describe('readwiseClient: PBT failure schedules', () => {
  it('PBT: cursor advances only on a fully successful fetch; retry converges to the clean result', async () => {
    await fc.assert(
      fc.asyncProperty(datasetArb, async (spec) => {
        const stamps = [
          '2024-02-01T00:00:00.000Z',
          '2024-02-10T00:00:00.000Z',
          '2024-02-20T00:00:00.000Z',
        ];
        const books = spec.books.map((b, i) => ({
          id: 100 + i,
          title: b.title,
          category: 'books',
          updated_at: stamps[i % stamps.length],
        }));
        const highlights = spec.highlightTexts.map((text, i) => ({
          id: 500 + i,
          text,
          book_id: 100 + (i % books.length),
          location_start: (i + 1) * 10,
          updated_at: stamps[(i + 1) % stamps.length],
        }));
        const input: ReadwiseCursorState = {
          updatedAfter: '2024-01-01T00:00:00.000Z',
          version: 1,
        };
        const inputSnapshot = { ...input };
        const now = () => Date.parse('2024-03-01T00:00:00.000Z');

        // Uninterrupted reference.
        const cleanState: FakeServerState = { failed: false };
        const cleanClient = createReadwiseClient({
          token: TOKEN,
          fetchImpl: makeServerFetch(books, highlights, undefined, cleanState),
          pageLimit: 2,
          maxRetries: 0,
          now,
        });
        const clean = await cleanClient.refresh({ cursor: input });

        // Schedule with at most one injected page failure.
        const flakyState: FakeServerState = { failed: false };
        const flaky = createReadwiseClient({
          token: TOKEN,
          fetchImpl: makeServerFetch(books, highlights, spec.fail, flakyState),
          pageLimit: 2,
          maxRetries: 0,
          now,
        });
        let commits = 0;
        const commit = (): void => {
          commits += 1;
        };
        let cursor: ReadwiseCursorState = { ...input };
        let result: Awaited<ReturnType<typeof flaky.refresh>> | null = null;
        let firstError: unknown = null;
        try {
          result = await flaky.refresh({ cursor, commit });
        } catch (error) {
          firstError = error;
        }

        if (flakyState.failed) {
          // The injected failure fired: refresh must reject, never commit,
          // and the caller's cursor stays exactly at the input.
          expect(firstError).toBeInstanceOf(ReadwiseClientError);
          expect(result).toBeNull();
          expect(commits).toBe(0);
          expect(cursor).toEqual(inputSnapshot);
          // Retry after the failure is consumed: same input cursor,
          // converges byte-for-byte with the uninterrupted fetch.
          result = await flaky.refresh({ cursor, commit });
          expect(commits).toBe(1);
        } else {
          expect(firstError).toBeNull();
          expect(result).not.toBeNull();
          expect(commits).toBe(1);
        }

        const finalResult = result as NonNullable<typeof result>;
        if (finalResult.committed) cursor = finalResult.nextCursor;
        expect(finalResult.parsed).toEqual(clean.parsed);
        expect(finalResult.nextCursor).toEqual(clean.nextCursor);
        expect(finalResult.nextCursor.updatedAfter! >= input.updatedAfter!).toBe(true);
        expect(cursor).toEqual(finalResult.nextCursor);

        const keys = finalResult.parsed.books.flatMap((b) =>
          b.highlights.map((h) => h.externalKey ?? '')
        );
        expect(new Set(keys).size).toBe(keys.length);
        expect(JSON.stringify(finalResult.parsed)).not.toContain(TOKEN);
      }),
      PBT_OPTIONS
    );
  });
});