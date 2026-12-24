/**
 * Service worker share target: last write wins across the file/text slots
 * so an old unconsumed payload can never hijack the next share.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SW_SOURCE = readFileSync(join(process.cwd(), 'public/sw.js'), 'utf8');
const ORIGIN = 'http://localhost:3000';
const FILE_URL = ORIGIN + '/__shared-file';
const TEXT_URL = ORIGIN + '/__shared-text';

interface FetchEventLike {
  request: {
    method: string;
    url: string;
    formData: () => Promise<FormData>;
  };
  respondWith: (response: Promise<Response>) => void;
}

function createSw() {
  const listeners = new Map<string, (event: FetchEventLike) => void>();
  const store = new Map<string, Response>();
  const cache = {
    async match(request: string | Request) {
      const key = typeof request === 'string' ? request : request.url;
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(request: string | Request, response: Response) {
      const key = typeof request === 'string' ? request : request.url;
      store.set(key, response);
    },
    async delete(request: string | Request) {
      const key = typeof request === 'string' ? request : request.url;
      return store.delete(key);
    },
    async keys() {
      return Array.from(store.keys());
    },
  };
  const caches = {
    async open(_name: string) {
      return cache;
    },
    async keys() {
      return [];
    },
    async delete() {
      return true;
    },
    async match() {
      return undefined;
    },
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener(type: string, listener: (event: FetchEventLike) => void) {
      listeners.set(type, listener);
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => [],
      openWindow: async () => undefined,
    },
    registration: { showNotification: async () => undefined },
    skipWaiting: async () => undefined,
  };
  const fetchMock = async () => new Response('ok');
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

  return {
    store,
    async share(fields: { title?: string; text?: string; url?: string; file?: File }) {
      const form = new FormData();
      if (fields.title !== undefined) form.append('title', fields.title);
      if (fields.text !== undefined) form.append('text', fields.text);
      if (fields.url !== undefined) form.append('url', fields.url);
      if (fields.file !== undefined) form.append('file', fields.file, fields.file.name);
      const pending: Array<Promise<Response>> = [];
      const listener = listeners.get('fetch');
      if (!listener) throw new Error('Missing fetch listener');
      listener({
        request: {
          method: 'POST',
          url: ORIGIN + '/share-target',
          formData: async () => form,
        },
        respondWith: (response) => {
          pending.push(response);
        },
      });
      expect(pending).toHaveLength(1);
      return pending[0];
    },
  };
}

describe('share target service worker', () => {
  it('parks text and clears an unconsumed file slot so the new text opens', async () => {
    const sw = createSw();
    sw.store.set(FILE_URL, new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/epub+zip' } }));

    const response = await sw.share({
      title: 'Fresh article',
      text: 'new words worth keeping',
      url: 'https://example.com/fresh',
    });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(ORIGIN + '/?shared=1');
    expect(sw.store.has(FILE_URL)).toBe(false);
    const textSlot = sw.store.get(TEXT_URL);
    expect(textSlot).toBeTruthy();
    expect(await textSlot!.json()).toEqual({
      title: 'Fresh article',
      text: 'new words worth keeping',
      url: 'https://example.com/fresh',
    });
  });

  it('parks a file and clears an unparked text slot so the new file opens', async () => {
    const sw = createSw();
    sw.store.set(
      TEXT_URL,
      new Response(JSON.stringify({ title: 'Old text', text: 'stale words', url: '' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const file = new File([new Uint8Array([9, 8, 7])], 'Shared Book.epub', {
      type: 'application/epub+zip',
    });

    const response = await sw.share({
      title: 'Shared Book',
      text: 'should not matter',
      file,
    });

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(ORIGIN + '/?shared=1');
    expect(sw.store.has(TEXT_URL)).toBe(false);
    const fileSlot = sw.store.get(FILE_URL);
    expect(fileSlot).toBeTruthy();
    expect(fileSlot!.headers.get('Content-Type')).toBe('application/epub+zip');
    expect(fileSlot!.headers.get('X-Shared-Filename')).toBe(encodeURIComponent('Shared Book.epub'));
    expect([...new Uint8Array(await fileSlot!.arrayBuffer())]).toEqual([9, 8, 7]);
  });

  it('overwrites an older unconsumed payload in the same slot', async () => {
    const sw = createSw();
    sw.store.set(
      TEXT_URL,
      new Response(JSON.stringify({ title: 'First', text: 'old', url: '' }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await sw.share({ title: 'Second', text: 'newer', url: '' });

    expect(await sw.store.get(TEXT_URL)!.json()).toEqual({
      title: 'Second',
      text: 'newer',
      url: '',
    });
  });

  it('redirects an empty share to the shelf without parking a payload', async () => {
    const sw = createSw();
    const response = await sw.share({ title: '  ', text: '', url: '' });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(ORIGIN + '/?shared=1');
    expect(sw.store.size).toBe(0);
  });
});
