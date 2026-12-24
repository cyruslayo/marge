/**
 * Passes the reader's place between their devices without waking the server.
 *
 * The server takes seconds to start, and a phone freezes a page the moment it is left. So the
 * place goes here first: a small sealed note per library, kept in the Durable Object. The server
 * still gets every place with the next full sync; this only makes sure the newest one is never
 * stuck on the device that was just put down.
 *
 * It decides nothing about who may do what. The server's own yes to a session is remembered.
 */
import {
  BOOK_ID_PATTERN,
  LIBRARY_HEADER,
  LIBRARY_PLACES_MAX,
  LIBRARY_PLACES_MAX_BYTES,
  type LibraryPlacesResponse,
} from '../src/core/librarySync/protocol';
import { mergePlace, parsePlaceRecord, type PlaceRecord } from '../src/core/librarySync/records';
import { SESSION_COOKIE } from '../src/core/guestAccount';

export interface RelayStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

interface KnownReader {
  library: string;
  until: number;
}

/** `v` rises with every change, so a device can ask for what is new since its last look. */
interface Kept {
  v: number;
  books: Record<string, { v: number; place: PlaceRecord }>;
}

interface Sealed {
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const DAY = 24 * 60 * 60_000;
/** How long the server's yes to a session holds. Every full sync renews it. */
const KNOWN_FOR = 7 * DAY;
const MAX_BOOKS = 2000;
const READER = 'marge:place-reader:';
const PLACES = 'marge:places:';

function sessionToken(request: Request): string | null {
  const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(
    request.headers.get('cookie') ?? ''
  );
  return match?.[1] ?? null;
}

async function readerKey(request: Request): Promise<string | null> {
  const token = sessionToken(request);
  if (!token) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return READER + [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function answer(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export class PlaceRelay {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: RelayStorage,
    private readonly masterKey: string | undefined
  ) {}

  /** Learns from what the server just answered to a request about a library. */
  async watch(request: Request, response: Response, now: number): Promise<void> {
    const { pathname } = new URL(request.url);
    const key = await readerKey(request);
    if (!key) return;
    if (pathname === '/api/auth/logout') {
      await this.storage.delete(key);
      return;
    }
    if (pathname !== '/api/library' && !pathname.startsWith('/api/library/')) return;
    if (response.status === 401 || response.status === 410) {
      await this.storage.delete(key);
      return;
    }
    const library = request.headers.get(LIBRARY_HEADER);
    if (!response.ok || !library || !this.masterKey) return;
    if (pathname === '/api/library' && request.method === 'DELETE') {
      await this.inTurn(async () => {
        await this.storage.delete(PLACES + library);
        await this.storage.delete(key);
      });
      return;
    }
    // Only a route that compares the named library with the account proves anything. Asking
    // `/api/library` which library one has succeeds whatever name is sent along.
    if (pathname !== '/api/library/changes') return;
    const known = await this.storage.get<KnownReader>(key);
    if (known?.library === library && known.until - now > KNOWN_FOR - DAY) return;
    await this.inTurn(async () => {
      if (!(await this.storage.get(PLACES + library))) {
        await this.save(library, { v: now, books: {} });
      }
      await this.storage.put(key, { library, until: now + KNOWN_FOR } satisfies KnownReader);
    });
    for (const [other, reader] of await this.storage.list<KnownReader>({ prefix: READER })) {
      if (reader.until < now) await this.storage.delete(other);
    }
  }

  /** Takes in this device's places and answers with the ones that changed since it last asked. */
  async handle(request: Request, now: number): Promise<Response> {
    if (!this.masterKey) return answer(404, { error: 'Not available', code: 'RELAY_OFF' });
    if (request.method !== 'POST') return answer(405, { error: 'Not allowed', code: 'METHOD' });
    const key = await readerKey(request);
    const reader = key ? await this.storage.get<KnownReader>(key) : undefined;
    const library = request.headers.get(LIBRARY_HEADER);
    // The device then does a full sync, where the server decides.
    if (!reader || reader.until < now || reader.library !== library) {
      return answer(401, { error: 'Sync with the server first', code: 'RELAY_UNKNOWN' });
    }
    if (Number(request.headers.get('content-length') ?? 0) > LIBRARY_PLACES_MAX_BYTES) {
      return answer(413, { error: 'Too large', code: 'TOO_LARGE' });
    }
    const text = await request.text();
    if (text.length > LIBRARY_PLACES_MAX_BYTES) {
      return answer(413, { error: 'Too large', code: 'TOO_LARGE' });
    }
    let since: number;
    const incoming = new Map<string, PlaceRecord>();
    try {
      const body = JSON.parse(text) as { since?: unknown; places?: unknown };
      since = Number(body.since ?? 0);
      if (!Number.isFinite(since) || !Array.isArray(body.places)) throw new Error('shape');
      if (body.places.length > LIBRARY_PLACES_MAX) throw new Error('count');
      for (const item of body.places as Array<{ id?: unknown; data?: unknown } | null>) {
        const place = parsePlaceRecord(item?.data);
        if (typeof item?.id !== 'string' || !BOOK_ID_PATTERN.test(item.id) || !place) {
          throw new Error('place');
        }
        incoming.set(item.id, notFromTheFuture(place, now));
      }
    } catch {
      return answer(400, { error: 'That is not a list of places', code: 'BAD_REQUEST' });
    }

    return this.inTurn(async () => {
      const kept = await this.open(library);
      if (!kept) return answer(401, { error: 'Sync with the server first', code: 'RELAY_UNKNOWN' });
      let changed = false;
      for (const [id, place] of incoming) {
        const had = Object.hasOwn(kept.books, id) ? kept.books[id].place : null;
        const merged = had ? mergePlace(place, had, null) : place;
        if (had && JSON.stringify(merged) === JSON.stringify(had)) continue;
        if (!changed) kept.v = Math.max(kept.v + 1, now);
        changed = true;
        kept.books[id] = { v: kept.v, place: merged };
      }
      if (changed) {
        const ids = Object.keys(kept.books);
        if (ids.length > MAX_BOOKS) {
          ids.sort((a, b) => kept.books[a].v - kept.books[b].v);
          for (const id of ids.slice(0, ids.length - MAX_BOOKS)) delete kept.books[id];
        }
        await this.save(library, kept);
      }
      return answer(200, {
        version: kept.v,
        places: Object.entries(kept.books)
          .filter(([, book]) => book.v > since)
          .map(([id, book]) => ({ id, data: book.place })),
      } satisfies LibraryPlacesResponse);
    });
  }

  /** One change at a time: sealing takes a moment, and another device may be writing. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async sealingKey(library: string): Promise<CryptoKey> {
    const bytes = new TextEncoder();
    const master = await crypto.subtle.importKey(
      'raw',
      bytes.encode(this.masterKey),
      'HKDF',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: bytes.encode(library), info: bytes.encode('marge places') },
      master,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  private async save(library: string, kept: Kept): Promise<void> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      await this.sealingKey(library),
      new TextEncoder().encode(JSON.stringify(kept))
    );
    await this.storage.put(PLACES + library, { iv, data } satisfies Sealed);
  }

  /** Null when the library was deleted, or never synced here. */
  private async open(library: string): Promise<Kept | null> {
    const sealed = await this.storage.get<Sealed>(PLACES + library);
    if (!sealed) return null;
    try {
      const data = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: sealed.iv },
        await this.sealingKey(library),
        sealed.data
      );
      return JSON.parse(new TextDecoder().decode(data)) as Kept;
    } catch {
      // The master key was changed. The devices and the server still have every place.
      return { v: 0, books: {} };
    }
  }
}

/** A device whose clock runs ahead must not win over every other device until then. */
function notFromTheFuture(place: PlaceRecord, now: number): PlaceRecord {
  return {
    ...place,
    spot: place.spot && { ...place.spot, at: Math.min(place.spot.at, now) },
    last_opened_at: place.last_opened_at && Math.min(place.last_opened_at, now),
  };
}
