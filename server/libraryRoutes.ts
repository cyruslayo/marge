/**
 * /api/library: one reader's books and reading places, kept with their account.
 *
 * Rules every route follows:
 *  - Only a signed-in session counts. A Circle capability is never enough.
 *  - The request names the library it is for. If the browser's account changed in the meantime,
 *    the names differ and nothing is read or written.
 *  - Something that belongs to another reader gets the same answer as something that never was.
 *  - Everything is sealed with the reader's own key before it is stored.
 */
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  BOOK_ID_PATTERN,
  LIBRARY_HEADER,
  LIBRARY_MAX_BOOK_BYTES,
  LIBRARY_MAX_RECORD_BYTES,
  LIBRARY_PART_BYTES,
  LIBRARY_PUSH_MAX_BYTES,
  LIBRARY_PUSH_MAX_RECORDS,
  SHA256_PATTERN,
  isLibraryKind,
  partCountFor,
  partSizeAt,
  type LibraryChangesResponse,
  type LibraryManifestResponse,
  type LibraryPackageWire,
  type LibraryPushRecord,
  type LibraryPushResult,
  type LibraryRecordWire,
  type LibraryUploadRequest,
} from '../src/core/librarySync/protocol';
import {
  LibraryKeyError,
  createReaderKey,
  recordName,
  seal,
  unseal,
  unwrapReaderKey,
  wrapReaderKey,
} from './libraryCrypto';
import type { StorageLimit } from './storageLimit';
import { libraryFileKey, type LibraryBookRow, type LibraryItemRow, type LibraryStore } from './libraryDb';

const PAGE_ROWS = 200;
const PAGE_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS = 30_000;
/** A second device leaves an upload that is still moving alone for this long. */
const UPLOAD_LEASE_MS = 2 * 60_000;
/** All readers share the storage in the $5 Cloudflare plan, so nobody may take much of it. */
export const LIBRARY_ACCOUNT_BYTES = 500 * 1024 * 1024;

export interface LibraryFiles {
  put(key: string, bytes: Buffer): Promise<void>;
  /** Null when there is no such file. */
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
}

/** Local folder, for development and tests. */
export function createDiskLibraryFiles(root: string): LibraryFiles {
  const pathFor = (key: string) => path.join(root, ...key.split('/'));
  return {
    async put(key, bytes) {
      const file = pathFor(key);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    },
    async get(key) {
      const file = pathFor(key);
      return existsSync(file) ? readFileSync(file) : null;
    },
    async remove(key) {
      rmSync(pathFor(key), { force: true });
    },
  };
}

interface R2Access {
  /** The object's address, with each "/" in the key kept as a separator. */
  url(key: string): string;
  headers(method: string, url: string, body: Buffer | null): Record<string, string>;
}

export function createR2LibraryFiles(access: R2Access): LibraryFiles {
  async function send(method: string, key: string, body: Buffer | null): Promise<Response> {
    const url = access.url(key);
    return fetch(url, {
      method,
      headers: access.headers(method, url, body),
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
  }
  return {
    async put(key, bytes) {
      const res = await send('PUT', key, bytes);
      if (!res.ok) throw new Error(`Storing a library file failed (${res.status})`);
    },
    async get(key) {
      const res = await send('GET', key, null);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Reading a library file failed (${res.status})`);
      return Buffer.from(await res.arrayBuffer());
    },
    async remove(key) {
      const res = await send('DELETE', key, null);
      if (!res.ok && res.status !== 404) {
        throw new Error(`Deleting a library file failed (${res.status})`);
      }
    },
  };
}

export interface LibraryRoutesConfig {
  store: LibraryStore;
  /** Null turns library sync off for the whole server. */
  masterKey: Buffer | null;
  /** Null when there is nowhere durable to keep books. */
  files: LibraryFiles | null;
  sessionUserId(req: http.IncomingMessage): string | null;
  readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer>;
  accountBytes?: number;
  /** Room for new files across every reader. */
  storage?: StorageLimit;
}

class Refusal extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new Refusal(404, 'NOT_FOUND', 'Not found');
const badRequest = (message: string) => new Refusal(400, 'BAD_REQUEST', message);

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function parseJson(raw: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw.toString('utf8') || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Falls through to the refusal.
  }
  throw badRequest('Expected a JSON object');
}

export function createLibraryRoutes(config: LibraryRoutesConfig) {
  const { store, masterKey, files } = config;
  const accountBytes = config.accountBytes ?? LIBRARY_ACCOUNT_BYTES;

  const itemContext = (userId: string, kind: string, name: string) =>
    `marge-library-item|${userId}|${kind}|${name}`;
  const manifestContext = (userId: string, packageId: string) =>
    `marge-library-manifest|${userId}|${packageId}`;
  const partContext = (userId: string, packageId: string, index: number) =>
    `marge-library-part|${userId}|${packageId}|${index}`;

  function openItem(userId: string, key: Buffer, row: LibraryItemRow): LibraryRecordWire {
    const opened = JSON.parse(
      unseal(key, row.sealed, itemContext(userId, row.kind, row.name)).toString('utf8')
    ) as { id: string; data: unknown };
    return {
      kind: row.kind as LibraryRecordWire['kind'],
      id: opened.id,
      seq: row.seq,
      data: opened.data,
    };
  }

  function openManifest(
    userId: string,
    key: Buffer,
    book: LibraryBookRow
  ): { id: string; parts: string[] } {
    return JSON.parse(
      unseal(key, book.sealed_manifest, manifestContext(userId, book.package_id)).toString('utf8')
    ) as { id: string; parts: string[] };
  }

  let draining: Promise<void> | null = null;

  /** Deletes files whose rows are gone. A failure leaves the file queued for the next attempt. */
  function drainTrash(): Promise<void> {
    if (!files) return Promise.resolve();
    draining ??= (async () => {
      // Without a pause, an empty queue would finish before `draining` is assigned and block
      // every later run.
      await Promise.resolve();
      try {
        for (;;) {
          const keys = store.listTrash();
          if (keys.length === 0) return;
          for (const key of keys) {
            await files.remove(key);
            store.clearTrash(key);
          }
        }
      } catch (err) {
        console.error('[marge-library] Could not delete some library files yet', err);
      } finally {
        draining = null;
      }
    })();
    return draining;
  }

  function changesSince(userId: string, key: Buffer, since: number): LibraryChangesResponse {
    const latest = store.getLibrary(userId)?.last_seq ?? 0;
    const items = store.listItemsSince(userId, since, PAGE_ROWS + 1);
    const books = store.listReadyBooksSince(userId, since, PAGE_ROWS + 1);
    const merged = [
      ...items.map((item) => ({ seq: item.seq, size: item.sealed.byteLength, item, book: null })),
      ...books.map((book) => ({ seq: book.seq, size: 200, item: null, book })),
    ].sort((a, b) => a.seq - b.seq);

    const records: LibraryRecordWire[] = [];
    const packages: LibraryPackageWire[] = [];
    let cursor = since;
    let bytes = 0;
    let taken = 0;
    for (const entry of merged) {
      if (taken >= PAGE_ROWS || (taken > 0 && bytes + entry.size > PAGE_BYTES)) break;
      if (entry.item) records.push(openItem(userId, key, entry.item));
      if (entry.book) {
        packages.push({
          id: openManifest(userId, key, entry.book).id,
          package_id: entry.book.package_id,
          bytes: entry.book.bytes,
          seq: entry.book.seq,
        });
      }
      cursor = entry.seq;
      bytes += entry.size;
      taken += 1;
    }
    return { records, packages, cursor, latest_seq: latest, more: taken < merged.length };
  }

  function push(userId: string, key: Buffer, body: Record<string, unknown>): LibraryPushResult[] {
    const records = body.records;
    if (!Array.isArray(records) || records.length > LIBRARY_PUSH_MAX_RECORDS) {
      throw badRequest(`records must be a list of at most ${LIBRARY_PUSH_MAX_RECORDS}`);
    }
    // Check every record before writing any, so a bad one cannot leave half a push behind.
    const checked = records.map((value) => {
      const record = value as Partial<LibraryPushRecord> | null;
      if (
        !record ||
        !isLibraryKind(record.kind) ||
        typeof record.id !== 'string' ||
        !BOOK_ID_PATTERN.test(record.id) ||
        !Number.isSafeInteger(record.base_seq) ||
        Number(record.base_seq) < 0 ||
        !record.data ||
        typeof record.data !== 'object'
      ) {
        throw badRequest('A record is not valid');
      }
      const plain = Buffer.from(JSON.stringify({ id: record.id, data: record.data }), 'utf8');
      if (plain.byteLength > LIBRARY_MAX_RECORD_BYTES) {
        throw new Refusal(413, 'RECORD_TOO_LARGE', 'A record is too large');
      }
      return { kind: record.kind, id: record.id, base_seq: Number(record.base_seq), plain };
    });
    if (store.countItems(userId) + checked.length > MAX_ITEMS) {
      throw new Refusal(413, 'LIBRARY_FULL', 'This library is full');
    }

    return checked.map(({ kind, id, base_seq, plain }) => {
      const name = recordName(key, kind, id);
      const seq = store.writeItem(userId, {
        kind,
        name,
        base_seq,
        sealed: seal(key, plain, itemContext(userId, kind, name)),
      });
      if (seq !== null) return { ok: true, kind, id, seq };
      const current = store.getItem(userId, kind, name);
      return { ok: false, kind, id, current: current ? openItem(userId, key, current) : null };
    });
  }

  async function startUpload(userId: string, key: Buffer, body: Record<string, unknown>) {
    const { id, bytes, parts } = body as Partial<LibraryUploadRequest>;
    if (typeof id !== 'string' || !BOOK_ID_PATTERN.test(id)) throw badRequest('id is not valid');
    if (!Number.isSafeInteger(bytes) || Number(bytes) <= 0) throw badRequest('bytes is not valid');
    const total = Number(bytes);
    if (total > LIBRARY_MAX_BOOK_BYTES) {
      throw new Refusal(413, 'BOOK_TOO_LARGE', 'This book is too large to sync');
    }
    if (
      !Array.isArray(parts) ||
      parts.length !== partCountFor(total) ||
      !parts.every((hash) => typeof hash === 'string' && SHA256_PATTERN.test(hash))
    ) {
      throw badRequest('parts does not match the size of the book');
    }

    const name = recordName(key, 'package', id);
    // Keyed, so the stored value says nothing about the content.
    const fingerprint = recordName(key, 'fingerprint', `${total}:${parts.join(',')}`);
    const existing = store.getBookByName(userId, name);
    if (existing?.ready) return { ready: true, package_id: existing.package_id };
    if (existing && existing.fingerprint === fingerprint) {
      return {
        ready: false,
        package_id: existing.package_id,
        received: store.listParts(existing.package_id),
      };
    }
    if (existing && Date.now() - existing.updated_at < UPLOAD_LEASE_MS) {
      throw new Refusal(409, 'UPLOAD_BUSY', 'Another device is uploading this book');
    }
    if (store.sumBookBytes(userId) - (existing?.bytes ?? 0) + total > accountBytes) {
      throw new Refusal(413, 'LIBRARY_FULL', 'This library is full');
    }
    if (config.storage && !(await config.storage.reserve(total))) {
      throw new Refusal(507, 'STORAGE_FULL', 'There is no room for new books right now');
    }
    // Another device may have started this book while the room was being checked.
    const current = store.getBookByName(userId, name);
    if (current?.package_id !== existing?.package_id || current?.ready !== existing?.ready) {
      throw new Refusal(409, 'UPLOAD_BUSY', 'Another device is uploading this book');
    }

    const packageId = crypto.randomBytes(24).toString('base64url');
    store.startBook(userId, {
      package_id: packageId,
      name,
      sealed_manifest: seal(
        key,
        Buffer.from(JSON.stringify({ id, parts }), 'utf8'),
        manifestContext(userId, packageId)
      ),
      fingerprint,
      bytes: total,
      part_count: parts.length,
    });
    if (existing) void drainTrash();
    return { ready: false, package_id: packageId, received: [] };
  }

  async function storePart(
    userId: string,
    key: Buffer,
    packageId: string,
    index: number,
    req: http.IncomingMessage
  ) {
    const book = store.getBook(userId, packageId);
    if (!book || index >= book.part_count) throw notFound();
    if (book.ready) return { ok: true };
    const bytes = await config.readBody(req, LIBRARY_PART_BYTES);
    const expected = openManifest(userId, key, book).parts[index];
    if (bytes.byteLength !== partSizeAt(book.bytes, index) || sha256(bytes) !== expected) {
      throw new Refusal(422, 'PART_DAMAGED', 'This part did not arrive intact');
    }
    await files!.put(
      libraryFileKey(packageId, index),
      seal(key, bytes, partContext(userId, packageId, index))
    );
    if (!store.recordPart(userId, packageId, index)) {
      void drainTrash();
      throw notFound();
    }
    return { ok: true };
  }

  function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async function route(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const { pathname } = url;
    if (!masterKey || !files) {
      throw new Refusal(503, 'LIBRARY_OFF', 'Library sync is not available');
    }
    const userId = config.sessionUserId(req);
    if (!userId) throw new Refusal(401, 'AUTH_REQUIRED', 'Sign in to sync your library');

    const library = store.getLibrary(userId);

    if (pathname === '/api/library' && method === 'GET') {
      sendJson(res, 200, { user_id: userId, library_id: library?.library_id ?? null });
      return;
    }

    if (pathname === '/api/library' && method === 'POST') {
      const body = parseJson(await config.readBody(req, 10_000));
      // The account the reader was looking at when they agreed.
      if (body.user_id !== userId) {
        throw new Refusal(409, 'ACCOUNT_CHANGED', 'You are signed in to another account now');
      }
      if (library) {
        unwrapReaderKey(masterKey, library.wrapped_key, userId);
        sendJson(res, 200, { library_id: library.library_id });
        return;
      }
      const created = store.ensureLibrary(
        userId,
        wrapReaderKey(masterKey, createReaderKey(), userId)
      );
      sendJson(res, 201, { library_id: created.library_id });
      return;
    }

    const named = req.headers[LIBRARY_HEADER];
    if (!library) throw new Refusal(410, 'LIBRARY_GONE', 'This synced library was deleted');
    if (typeof named !== 'string' || named !== library.library_id) {
      throw new Refusal(409, 'LIBRARY_CHANGED', 'This request is for another library');
    }

    if (pathname === '/api/library' && method === 'DELETE') {
      store.deleteLibrary(userId);
      void drainTrash();
      sendJson(res, 200, { ok: true });
      return;
    }

    const key = unwrapReaderKey(masterKey, library.wrapped_key, userId);

    if (pathname === '/api/library/changes' && method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isSafeInteger(since) || since < 0) throw badRequest('since is not valid');
      sendJson(res, 200, changesSince(userId, key, since));
      return;
    }

    if (pathname === '/api/library/changes' && method === 'POST') {
      const body = parseJson(await config.readBody(req, LIBRARY_PUSH_MAX_BYTES));
      sendJson(res, 200, { results: push(userId, key, body) });
      return;
    }

    if (pathname === '/api/library/books' && method === 'POST') {
      const body = parseJson(await config.readBody(req, 64 * 1024));
      sendJson(res, 200, await startUpload(userId, key, body));
      return;
    }

    const bookMatch = pathname.match(
      /^\/api\/library\/books\/([A-Za-z0-9_-]{32})(?:\/(complete|parts\/(\d{1,4})))?$/
    );
    if (!bookMatch) throw notFound();
    const [, packageId, action, partText] = bookMatch;

    if (action === undefined && method === 'GET') {
      const book = store.getBook(userId, packageId);
      if (!book?.ready) throw notFound();
      const manifest = openManifest(userId, key, book);
      sendJson(res, 200, {
        package_id: packageId,
        id: manifest.id,
        bytes: book.bytes,
        parts: manifest.parts,
      } satisfies LibraryManifestResponse);
      return;
    }

    if (action === 'complete' && method === 'POST') {
      if (!store.getBook(userId, packageId)) throw notFound();
      if (!store.finishBook(userId, packageId)) {
        throw new Refusal(409, 'PARTS_MISSING', 'Some parts have not arrived yet');
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (partText !== undefined && method === 'PUT') {
      sendJson(res, 200, await storePart(userId, key, packageId, Number(partText), req));
      return;
    }

    if (partText !== undefined && method === 'GET') {
      const index = Number(partText);
      const book = store.getBook(userId, packageId);
      if (!book?.ready || index >= book.part_count) throw notFound();
      const sealed = await files.get(libraryFileKey(packageId, index));
      if (!sealed) throw notFound();
      const bytes = unseal(key, sealed, partContext(userId, packageId, index));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
      });
      res.end(bytes);
      return;
    }

    throw notFound();
  }

  return {
    drainTrash,
    /** Answers the request and returns true, or returns false when it is not for the library. */
    async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
      if (url.pathname !== '/api/library' && !url.pathname.startsWith('/api/library/')) return false;
      res.setHeader('Cache-Control', 'no-store');
      try {
        await route(req, res, url);
      } catch (err) {
        if (err instanceof Refusal) {
          // The body of a refused upload is not read, so the connection cannot be reused.
          if (!req.complete) res.setHeader('Connection', 'close');
          sendJson(res, err.status, { error: err.message, code: err.code });
        } else if (err instanceof LibraryKeyError) {
          console.error('[marge-library]', err.message);
          sendJson(res, 503, { error: 'Library sync is not available', code: 'LIBRARY_KEY' });
        } else {
          throw err;
        }
      }
      return true;
    },
  };
}
