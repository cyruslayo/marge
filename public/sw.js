const CACHE_NAME = 'marge-shell-v4';
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest'];

/** Shared files wait here between the OS share sheet and the library screen. */
const SHARE_CACHE = 'marge-share-v1';
const SHARED_FILE_PATH = '/__shared-file';

const SHARED_TEXT_PATH = '/__shared-text';

/**
 * "Share to Marge": the manifest share target POSTs a multipart form here.
 * Files are parked in cache so the app can pick them up after the redirect.
 * Text/title/URL shares are parked alongside as a small JSON payload; the
 * library screen turns that into a capture draft. Nothing is fetched.
 */
async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const cache = await caches.open(SHARE_CACHE);
    const fileUrl = new URL(SHARED_FILE_PATH, self.location.origin).href;
    const textUrl = new URL(SHARED_TEXT_PATH, self.location.origin).href;
    const clearSlot = async (url) => {
      if (typeof cache.delete !== 'function') return;
      try {
        await cache.delete(url);
      } catch {
        // Best-effort: the new share still writes its own slot below.
      }
    };
    const textPart = (name) => {
      const value = formData.get(name);
      return typeof value === 'string' ? value : '';
    };
    const title = textPart('title');
    const text = textPart('text');
    const url = textPart('url');
    const file = formData.get('file');
    if (file instanceof File) {
      // Last write wins: clear any unconsumed text share so this file opens.
      await clearSlot(textUrl);
      const headers = new Headers();
      headers.set('Content-Type', file.type || 'application/octet-stream');
      headers.set('X-Shared-Filename', encodeURIComponent(file.name));
      await cache.put(new Request(fileUrl), new Response(file, { headers }));
      return Response.redirect(new URL('/?shared=1', self.location.origin).href, 303);
    }
    if (title.trim() || text.trim() || url.trim()) {
      // Last write wins: clear any unconsumed file share so this text opens.
      await clearSlot(fileUrl);
      await cache.put(
        new Request(textUrl),
        new Response(JSON.stringify({ title, text, url }), {
          headers: { 'Content-Type': 'application/json' },
        })
      );
      return Response.redirect(new URL('/?shared=1', self.location.origin).href, 303);
    }
  } catch {
    // A malformed share still lands on the shelf instead of an error page.
  }
  return Response.redirect(new URL('/', self.location.origin).href, 303);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => {})
  );
});

/** Shows a spoiler-safe notification sent by the Marge server. */
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch {
      data = { body: event.data.text() };
    }
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'Marge';
  const body = typeof data.body === 'string' ? data.body : '';
  const url = typeof data.url === 'string' && data.url ? data.url : '/';
  const kind = typeof data.kind === 'string' ? data.kind : 'marge';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: kind,
      renotify: true,
      data: { url, kind },
    })
  );
});

/** Focuses an open Marge window (and navigates it), or opens a new one. */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : '/';
  const absolute = new URL(targetUrl, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of windows) {
        if (new URL(client.url).origin !== self.location.origin) continue;
        if ('navigate' in client) {
          try {
            await client.navigate(absolute);
          } catch {
            // Some browsers refuse navigate(); focusing is still useful.
          }
        }
        if ('focus' in client) {
          await client.focus();
          return;
        }
      }
      await self.clients.openWindow(absolute);
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== SHARE_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // The OS share sheet POSTs the file here; answer before the GET-only paths below.
  if (request.method === 'POST' && url.origin === self.location.origin) {
    if (url.pathname === '/share-target') {
      event.respondWith(handleShareTarget(request));
      return;
    }
  }

  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  // Cache-first for hashed Vite assets and bundled fonts
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/')) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
    return;
  }

  // Stale-while-revalidate for navigation & shell files
  if (request.mode === 'navigate' || APP_SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (response.ok) {
              const copy = response.clone();
              void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
          .catch(() => cached || caches.match('/index.html'));
        return cached || networkFetch;
      })
    );
  }
});
