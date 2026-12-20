/**
 * Service worker shell caching: navigations must prefer fresh HTML so a deploy
 * cannot strand returning readers on a cached page that points at removed assets.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const SW_SOURCE = readFileSync(join(process.cwd(), 'public/sw.js'), 'utf8');
const ORIGIN = 'http://localhost:3000';
const SHELL_CACHE = 'marge-shell-v6';

interface RequestLike {
  method: string;
  url: string;
  mode?: string;
}

interface FetchEventLike {
  request: RequestLike;
  respondWith: (response: Promise<Response>) => void;
}

interface ExtendableEventLike {
  waitUntil: (promise: Promise<unknown>) => void;
}

type FetchListener = (event: FetchEventLike) => void;
type LifecycleListener = (event: ExtendableEventLike) => void;

class MemoryCache {
  readonly store = new Map<string, Response>();

  private key(request: string | RequestLike): string {
    const raw = typeof request === 'string' ? request : request.url;
    return new URL(raw, ORIGIN).href;
  }

  async match(request: string | RequestLike): Promise<Response | undefined> {
    const hit = this.store.get(this.key(request));
    return hit ? hit.clone() : undefined;
  }

  async put(request: string | RequestLike, response: Response): Promise<void> {
    this.store.set(this.key(request), response);
  }

  async addAll(requests: string[]): Promise<void> {
    for (const request of requests) {
      this.store.set(this.key(request), new Response('shell'));
    }
  }
}

interface WindowClientLike {
  url: string;
  navigate: (url: string) => Promise<unknown>;
}

function createSw(
  options: {
    network?: (request: RequestLike) => Promise<Response>;
    caches?: Map<string, MemoryCache>;
    clients?: WindowClientLike[];
  } = {}
) {
  const cacheMap = options.caches ?? new Map<string, MemoryCache>();
  const openCache = (name: string): MemoryCache => {
    let cache = cacheMap.get(name);
    if (!cache) {
      cache = new MemoryCache();
      cacheMap.set(name, cache);
    }
    return cache;
  };
  const caches = {
    async open(name: string) {
      return openCache(name);
    },
    async keys() {
      return Array.from(cacheMap.keys());
    },
    async delete(name: string) {
      return cacheMap.delete(name);
    },
    async has(name: string) {
      return cacheMap.has(name);
    },
    async match(request: string | RequestLike) {
      for (const cache of cacheMap.values()) {
        const hit = await cache.match(request);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const network =
    options.network ?? (async (_request: RequestLike) => new Response('ok'));
  const fetchMock = vi.fn((request: RequestLike) => network(request));
  const claim = vi.fn(async () => undefined);
  const skipWaiting = vi.fn(async () => undefined);
  const fetchListeners: FetchListener[] = [];
  const installListeners: LifecycleListener[] = [];
  const activateListeners: LifecycleListener[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener(type: string, listener: unknown) {
      if (type === 'fetch') fetchListeners.push(listener as FetchListener);
      if (type === 'install') installListeners.push(listener as LifecycleListener);
      if (type === 'activate') activateListeners.push(listener as LifecycleListener);
    },
    clients: {
      claim,
      matchAll: async () => options.clients ?? [],
      openWindow: async () => undefined,
    },
    registration: { showNotification: async () => undefined },
    skipWaiting,
  };
  const factory = new Function(
    'self',
    'caches',
    'fetch',
    'Response',
    'Request',
    'URL',
    'Headers',
    'File',
    'FormData',
    SW_SOURCE
  );
  factory(self, caches, fetchMock, Response, Request, URL, Headers, File, FormData);

  async function dispatchFetch(request: RequestLike): Promise<Response> {
    const listener = fetchListeners[0];
    if (!listener) throw new Error('Missing fetch listener');
    let responded: Promise<Response> | undefined;
    listener({
      request,
      respondWith: (response) => {
        responded = response;
      },
    });
    if (!responded) throw new Error('Fetch event was not handled');
    return responded;
  }

  async function install(): Promise<void> {
    const listener = installListeners[0];
    if (!listener) throw new Error('Missing install listener');
    const waits: Promise<unknown>[] = [];
    listener({ waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
  }

  async function activate(): Promise<void> {
    const listener = activateListeners[0];
    if (!listener) throw new Error('Missing activate listener');
    const waits: Promise<unknown>[] = [];
    listener({ waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
  }

  return { cacheMap, fetchMock, claim, skipWaiting, openCache, dispatchFetch, install, activate };
}

describe('shell cache service worker', () => {
  it('takes over immediately when the browser still has the stale v4 shell', async () => {
    const sw = createSw({
      caches: new Map([['marge-shell-v4', new MemoryCache()]]),
    });

    await sw.install();

    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
    expect(sw.cacheMap.has(SHELL_CACHE)).toBe(true);
  });

  it('waits for the reader on normal upgrades without the stale v4 shell', async () => {
    const sw = createSw({
      caches: new Map([['marge-shell-v5', new MemoryCache()]]),
    });

    await sw.install();

    expect(sw.skipWaiting).not.toHaveBeenCalled();
    expect(sw.cacheMap.has(SHELL_CACHE)).toBe(true);
  });

  it('returns fresh HTML for navigations and refreshes the offline copy', async () => {
    const sw = createSw({
      network: async () => new Response('<html>new deploy</html>'),
    });
    const cache = sw.openCache(SHELL_CACHE);
    await cache.put('/index.html', new Response('<html>old deploy</html>'));

    const response = await sw.dispatchFetch({
      method: 'GET',
      url: ORIGIN + '/',
      mode: 'navigate',
    });

    expect(await response.text()).toBe('<html>new deploy</html>');
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);
    const offlineCopy = await cache.match('/index.html');
    expect(await offlineCopy!.text()).toBe('<html>new deploy</html>');
  });

  it('falls back to the cached shell when a navigation cannot reach the network', async () => {
    const sw = createSw({
      network: async () => {
        throw new Error('offline');
      },
    });
    await sw.openCache(SHELL_CACHE).put('/index.html', new Response('<html>offline shell</html>'));

    const response = await sw.dispatchFetch({
      method: 'GET',
      url: ORIGIN + '/read/book-1',
      mode: 'navigate',
    });

    expect(await response.text()).toBe('<html>offline shell</html>');
  });

  it('drops the previous release shell on activate but keeps shared files', async () => {
    const oldCache = new MemoryCache();
    await oldCache.put('/index.html', new Response('stale'));
    const shareCache = new MemoryCache();
    await shareCache.put('/__shared-file', new Response('shared'));
    const sw = createSw({
      caches: new Map([
        ['marge-shell-v4', oldCache],
        ['marge-share-v1', shareCache],
      ]),
    });

    await sw.activate();

    expect([...sw.cacheMap.keys()]).toEqual(['marge-share-v1']);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it('navigates windows stuck on the stale v4 shell once v6 activates', async () => {
    const client: WindowClientLike = {
      url: ORIGIN + '/',
      navigate: vi.fn(async () => undefined),
    };
    const sw = createSw({
      caches: new Map([['marge-shell-v4', new MemoryCache()]]),
      clients: [client],
    });

    await sw.activate();

    expect(client.navigate).toHaveBeenCalledWith(ORIGIN + '/');
    expect(sw.cacheMap.has('marge-shell-v4')).toBe(false);
  });

  it('does not navigate clients on a normal v6 activation', async () => {
    const client: WindowClientLike = {
      url: ORIGIN + '/',
      navigate: vi.fn(async () => undefined),
    };
    const sw = createSw({
      caches: new Map([['marge-shell-v5', new MemoryCache()]]),
      clients: [client],
    });

    await sw.activate();

    expect(client.navigate).not.toHaveBeenCalled();
  });

  it('keeps serving cached hashed assets without hitting the network', async () => {
    const sw = createSw({
      network: async () => new Response('network asset'),
    });
    await sw.openCache(SHELL_CACHE).put('/assets/app-abc123.js', new Response('cached asset'));

    const response = await sw.dispatchFetch({
      method: 'GET',
      url: ORIGIN + '/assets/app-abc123.js',
    });

    expect(await response.text()).toBe('cached asset');
    expect(sw.fetchMock).not.toHaveBeenCalled();
  });

  it('caches a new hashed asset after fetching it', async () => {
    const sw = createSw({
      network: async () => new Response('new asset'),
    });

    const response = await sw.dispatchFetch({
      method: 'GET',
      url: ORIGIN + '/assets/app-new.js',
    });

    expect(await response.text()).toBe('new asset');
    await vi.waitFor(async () => {
      const cached = await sw.openCache(SHELL_CACHE).match('/assets/app-new.js');
      expect(await cached?.text()).toBe('new asset');
    });
  });
});
