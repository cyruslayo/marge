import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LIBRARY_HEADER,
  LIBRARY_PART_BYTES,
  type LibraryChangesResponse,
  type LibraryPushResult,
} from '../src/core/librarySync/protocol';
import { createMargeServer, type MargeServerOptions } from './index';
import { parseMasterKey, seal, unseal } from './libraryCrypto';

const MASTER = crypto.randomBytes(32).toString('base64');
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

interface Reader {
  id: string;
  token: string;
  library: string;
}

function sha(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function partsOf(bytes: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += LIBRARY_PART_BYTES) {
    parts.push(bytes.subarray(i, i + LIBRARY_PART_BYTES));
  }
  return parts;
}

async function boot(options: Partial<MargeServerOptions> = {}, dir?: string) {
  const root = dir ?? mkdtempSync(path.join(os.tmpdir(), 'marge-library-'));
  const app = createMargeServer({
    dbPath: path.join(root, 'marge.sqlite'),
    blobsDir: path.join(root, 'blobs'),
    requireAuth: true,
    rateLimitPerMinute: 0,
    libraryMasterKey: MASTER,
    ...options,
  });
  const port = await app.start(0);
  const base = `http://127.0.0.1:${port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  if (!dir) cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(close);

  const call = (
    route: string,
    init: { method?: string; token?: string; library?: string; body?: BodyInit; headers?: Record<string, string> } = {}
  ) =>
    fetch(`${base}${route}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...(init.library ? { [LIBRARY_HEADER]: init.library } : {}),
        ...init.headers,
      },
      body: init.body,
    });

  function account(name: string): Omit<Reader, 'library'> {
    const user = app.repo.upsertUserByEmail({ email: `${name}@example.test` });
    const token = crypto.randomBytes(16).toString('hex');
    app.repo.createSession(user.id, sha(Buffer.from(token)));
    return { id: user.id, token };
  }

  async function reader(name: string): Promise<Reader> {
    const { id, token } = account(name);
    const res = await call('/api/library', {
      method: 'POST',
      token,
      body: JSON.stringify({ user_id: id }),
    });
    expect(res.status).toBe(201);
    return { id, token, library: ((await res.json()) as { library_id: string }).library_id };
  }

  async function push(who: Reader, records: unknown[]) {
    return call('/api/library/changes', {
      method: 'POST',
      token: who.token,
      library: who.library,
      body: JSON.stringify({ records }),
    });
  }

  async function changes(who: Reader, since = 0): Promise<LibraryChangesResponse> {
    const res = await call(`/api/library/changes?since=${since}`, who);
    expect(res.status).toBe(200);
    return (await res.json()) as LibraryChangesResponse;
  }

  async function startUpload(who: Reader, id: string, bytes: Buffer) {
    return call('/api/library/books', {
      method: 'POST',
      token: who.token,
      library: who.library,
      body: JSON.stringify({ id, bytes: bytes.length, parts: partsOf(bytes).map(sha) }),
    });
  }

  const putPart = (who: Reader, pkg: string, index: number, bytes: Uint8Array) =>
    call(`/api/library/books/${pkg}/parts/${index}`, {
      method: 'PUT',
      token: who.token,
      library: who.library,
      body: new Uint8Array(bytes),
    });

  async function upload(who: Reader, id: string, bytes: Buffer): Promise<string> {
    const started = (await (await startUpload(who, id, bytes)).json()) as { package_id: string };
    for (const [i, part] of partsOf(bytes).entries()) {
      expect((await putPart(who, started.package_id, i, part)).status).toBe(200);
    }
    const done = await call(`/api/library/books/${started.package_id}/complete`, {
      method: 'POST',
      token: who.token,
      library: who.library,
    });
    expect(done.status).toBe(200);
    return started.package_id;
  }

  return { app, root, base, close, call, account, reader, push, changes, startUpload, putPart, upload };
}

const book = (id: string, title: string, base_seq = 0) => ({
  kind: 'book',
  id,
  base_seq,
  data: { title },
});

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

describe('library records', () => {
  it('returns what was pushed, and only changes after the cursor', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const res = (await (await s.push(ann, [book('b1', 'One'), book('b2', 'Two')])).json()) as {
      results: LibraryPushResult[];
    };
    expect(res.results.every((r) => r.ok)).toBe(true);
    const first = await s.changes(ann);
    expect(first.records.map((r) => [r.id, r.data])).toEqual([
      ['b1', { title: 'One' }],
      ['b2', { title: 'Two' }],
    ]);
    expect(first.cursor).toBe(first.latest_seq);
    expect((await s.changes(ann, first.cursor)).records).toEqual([]);
  });

  it('refuses a write made on an old version and hands back the current one', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    await s.push(ann, [book('b1', 'One')]);
    const [current] = (await s.changes(ann)).records;
    const stale = (await (await s.push(ann, [book('b1', 'Stale')])).json()) as {
      results: LibraryPushResult[];
    };
    expect(stale.results[0]).toMatchObject({ ok: false, current: { data: { title: 'One' } } });
    const fresh = (await (await s.push(ann, [book('b1', 'New', current.seq)])).json()) as {
      results: LibraryPushResult[];
    };
    expect(fresh.results[0].ok).toBe(true);
    expect((await s.changes(ann)).records[0].data).toEqual({ title: 'New' });
  });

  it('pages through a large library without skipping anything', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const ids = Array.from({ length: 450 }, (_, i) => `book-${i}`);
    for (let i = 0; i < ids.length; i += 90) {
      await s.push(ann, ids.slice(i, i + 90).map((id) => book(id, id)));
    }
    const seen: string[] = [];
    let since = 0;
    for (let more = true; more; ) {
      const page = await s.changes(ann, since);
      seen.push(...page.records.map((r) => r.id));
      since = page.cursor;
      more = page.more;
    }
    expect(seen.sort()).toEqual([...ids].sort());
  });

  it('writes nothing when one record in a push is not valid', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    for (const bad of [
      { ...book('b2', 'x'), kind: 'note' },
      { ...book('b2', 'x'), id: '../b2' },
      { ...book('b2', 'x'), base_seq: -1 },
      { ...book('b2', 'x'), data: null },
    ]) {
      expect((await s.push(ann, [book('b1', 'One'), bad])).status).toBe(400);
    }
    const huge = { ...book('b2', 'x'), data: { title: 'x'.repeat(500_000) } };
    expect((await s.push(ann, [book('b1', 'One'), huge])).status).toBe(413);
    expect((await s.changes(ann)).records).toEqual([]);
  });
});

describe('book files', () => {
  it('stores a book in parts and gives it back byte for byte', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const bytes = crypto.randomBytes(LIBRARY_PART_BYTES + 1234);
    const pkg = await s.upload(ann, 'b1', bytes);
    expect((await s.changes(ann)).packages).toMatchObject([
      { id: 'b1', package_id: pkg, bytes: bytes.length },
    ]);
    const manifest = (await (await s.call(`/api/library/books/${pkg}`, ann)).json()) as {
      parts: string[];
    };
    const got: Buffer[] = [];
    for (let i = 0; i < manifest.parts.length; i++) {
      const res = await s.call(`/api/library/books/${pkg}/parts/${i}`, ann);
      expect(res.headers.get('cache-control')).toBe('no-store');
      got.push(Buffer.from(await res.arrayBuffer()));
    }
    expect(Buffer.concat(got).equals(bytes)).toBe(true);
  });

  it('resumes after an interruption, and hides the book until every part is in', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const bytes = crypto.randomBytes(LIBRARY_PART_BYTES * 2 + 5);
    const parts = partsOf(bytes);
    const { package_id } = (await (await s.startUpload(ann, 'b1', bytes)).json()) as {
      package_id: string;
    };
    await s.putPart(ann, package_id, 1, parts[1]);

    const early = await s.call(`/api/library/books/${package_id}/complete`, { ...ann, method: 'POST' });
    expect(early.status).toBe(409);
    expect((await s.changes(ann)).packages).toEqual([]);
    expect((await s.call(`/api/library/books/${package_id}`, ann)).status).toBe(404);
    expect((await s.call(`/api/library/books/${package_id}/parts/1`, ann)).status).toBe(404);

    const again = await (await s.startUpload(ann, 'b1', bytes)).json();
    expect(again).toEqual({ ready: false, package_id, received: [1] });
  });

  it('refuses a damaged part', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const bytes = crypto.randomBytes(5000);
    const { package_id } = (await (await s.startUpload(ann, 'b1', bytes)).json()) as {
      package_id: string;
    };
    const damaged = Buffer.from(bytes);
    damaged[10] ^= 1;
    expect((await s.putPart(ann, package_id, 0, damaged)).status).toBe(422);
    expect((await s.putPart(ann, package_id, 0, bytes.subarray(0, 4000))).status).toBe(422);
    expect((await s.putPart(ann, package_id, 1, bytes)).status).toBe(404);
  });

  it('leaves an upload in progress alone, and skips a book that is already there', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const a = crypto.randomBytes(100);
    const b = crypto.randomBytes(100);
    await s.startUpload(ann, 'b1', a);
    expect((await s.startUpload(ann, 'b1', b)).status).toBe(409);
    const pkg = await s.upload(ann, 'b1', a);
    expect(await (await s.startUpload(ann, 'b1', b)).json()).toEqual({ ready: true, package_id: pkg });
  });

  it('limits the size of one book', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const res = await s.call('/api/library/books', {
      ...ann,
      method: 'POST',
      body: JSON.stringify({ id: 'b1', bytes: 201 * 1024 * 1024, parts: [] }),
    });
    expect(res.status).toBe(413);
  });
});

describe('who can reach a library', () => {
  it('never lets one reader reach another reader’s books, by any route', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const bob = await s.reader('bob');
    const bytes = crypto.randomBytes(3000);
    await s.push(ann, [book('b1', 'Ann’s book')]);
    const pkg = await s.upload(ann, 'b1', bytes);
    const unfinished = (await (await s.startUpload(ann, 'b2', bytes)).json()) as {
      package_id: string;
    };

    const routes: Array<[string, string, BodyInit?]> = [
      ['GET', `/api/library/books/${pkg}`],
      ['GET', `/api/library/books/${pkg}/parts/0`],
      ['PUT', `/api/library/books/${pkg}/parts/0`, new Uint8Array(bytes)],
      ['PUT', `/api/library/books/${unfinished.package_id}/parts/0`, new Uint8Array(bytes)],
      ['POST', `/api/library/books/${unfinished.package_id}/complete`],
      ['GET', '/api/library/changes'],
      ['POST', '/api/library/changes', JSON.stringify({ records: [book('b1', 'Taken over', 1)] })],
      ['POST', '/api/library/books', JSON.stringify({ id: 'b1', bytes: 1, parts: [sha(bytes)] })],
      ['DELETE', '/api/library'],
    ];
    const madeUp = 'A'.repeat(32);
    for (const [method, route, body] of routes) {
      // Bob's session with Ann's library name.
      const crossed = await s.call(route, { method, token: bob.token, library: ann.library, body });
      expect([method, route, crossed.status]).toEqual([method, route, 409]);
      // No session, with and without her library name.
      for (const library of [undefined, ann.library]) {
        const anon = await s.call(route, { method, library, body });
        expect([method, route, anon.status]).toEqual([method, route, 401]);
      }
      // A made-up session.
      expect((await s.call(route, { method, token: 'nope', library: ann.library, body })).status).toBe(401);
      // A Circle capability is not a session.
      const capability = await s.call(route, {
        method,
        library: ann.library,
        body,
        headers: { 'x-marge-capability': 'anything' },
      });
      expect(capability.status).toBe(401);
    }
    // In his own library, her package looks exactly like one that does not exist.
    for (const [method, suffix, body] of [
      ['GET', ''],
      ['GET', '/parts/0'],
      ['PUT', '/parts/0', new Uint8Array(bytes)],
      ['POST', '/complete'],
    ] as Array<[string, string, BodyInit?]>) {
      const hers = await s.call(`/api/library/books/${pkg}${suffix}`, { ...bob, method, body });
      const none = await s.call(`/api/library/books/${madeUp}${suffix}`, { ...bob, method, body });
      expect([hers.status, await hers.text()]).toEqual([none.status, await none.text()]);
      expect(hers.status).toBe(404);
    }
    expect(await s.changes(bob)).toMatchObject({ records: [], packages: [] });
    // Nothing of hers moved.
    expect((await s.changes(ann)).records[0].data).toEqual({ title: 'Ann’s book' });
    expect((await s.call(`/api/library/books/${pkg}/parts/0`, ann)).status).toBe(200);
  });

  it('keeps two readers with the same book fully apart', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const bob = await s.reader('bob');
    const bytes = crypto.randomBytes(3000);
    const hers = await s.upload(ann, 'same', bytes);
    expect(await (await s.startUpload(bob, 'same', bytes)).json()).toMatchObject({
      ready: false,
      received: [],
    });
    const his = await s.upload(bob, 'same', bytes);
    expect(his).not.toBe(hers);
    await s.call('/api/library', { ...bob, method: 'DELETE' });
    expect((await s.call(`/api/library/books/${hers}/parts/0`, ann)).status).toBe(200);
  });

  it('does not turn sync on for an account the reader did not agree with', async () => {
    const s = await boot();
    const ann = s.account('ann');
    const bob = s.account('bob');
    const res = await s.call('/api/library', {
      method: 'POST',
      token: bob.token,
      body: JSON.stringify({ user_id: ann.id }),
    });
    expect(res.status).toBe(409);
    expect(await (await s.call('/api/library', { token: bob.token })).json()).toEqual({
      user_id: bob.id,
      library_id: null,
    });
  });

  it('refuses synced files on the shared file route, however the name is written', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const pkg = await s.upload(ann, 'b1', crypto.randomBytes(3000));
    const names = [
      'library',
      `library/${pkg}/0`,
      `library%2F${pkg}%2F0`,
      `library%2f${pkg}%2f0`,
      `%6cibrary%2F${pkg}%2F0`,
      `library%5C${pkg}%5C0`,
      `x%2F..%2Flibrary%2F${pkg}%2F0`,
      `library%252F${pkg}%252F0`,
      pkg,
      '0',
    ];
    for (const name of names) {
      for (const token of [undefined, ann.token]) {
        const res = await s.call(`/api/blobs/${name}`, { token });
        expect([name, res.status]).toEqual([name, 404]);
      }
      const put = await s.call(`/api/blobs/library%2F${pkg}%2F0`, {
        method: 'PUT',
        token: ann.token,
        body: 'overwrite',
      });
      expect(put.status).toBe(404);
    }
    expect((await s.call(`/api/library/books/${pkg}/parts/0`, ann)).status).toBe(200);
  });
});

describe('what is stored', () => {
  it('holds no title, book id or content in the open', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    const content = Buffer.from('a very recognisable sentence '.repeat(200));
    await s.push(ann, [book('recognisable-hash', 'Recognisable Title')]);
    await s.upload(ann, 'recognisable-hash', content);
    await s.close();
    const stored = filesUnder(s.root);
    expect(stored.some((file) => file.includes(`${path.sep}library${path.sep}`))).toBe(true);
    for (const file of stored) {
      const raw = readFileSync(file);
      for (const secret of ['recognisable', 'Recognisable Title', sha(content), MASTER]) {
        expect([file, secret, raw.includes(secret)]).toEqual([file, secret, false]);
      }
      expect(raw.includes(Buffer.from(MASTER, 'base64'))).toBe(false);
    }
  });

  it('erases records, key and files when the library is deleted', async () => {
    const s = await boot();
    const ann = await s.reader('ann');
    await s.push(ann, [book('b1', 'One')]);
    await s.upload(ann, 'b1', crypto.randomBytes(3000));
    expect((await s.call('/api/library', { ...ann, method: 'DELETE' })).status).toBe(200);
    await vi.waitFor(() => expect(filesUnder(path.join(s.root, 'blobs', 'library'))).toEqual([]));
    // Another device learns that it was deleted, instead of quietly filling it up again.
    expect((await s.call('/api/library/changes', ann)).status).toBe(410);
    const again = await s.call('/api/library', {
      method: 'POST',
      token: ann.token,
      body: JSON.stringify({ user_id: ann.id }),
    });
    const { library_id } = (await again.json()) as { library_id: string };
    expect(library_id).not.toBe(ann.library);
    expect((await s.call('/api/library/changes', ann)).status).toBe(409);
    expect((await s.changes({ ...ann, library: library_id })).records).toEqual([]);
  });
});

describe('the master key', () => {
  it('keeps library sync off without a usable one', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => quiet.mockRestore());
    for (const libraryMasterKey of ['', 'too short']) {
      const s = await boot({ libraryMasterKey });
      const ann = s.account('ann');
      expect((await s.call('/api/library', { token: ann.token })).status).toBe(503);
    }
  });

  it('never replaces a reader’s key when the master key is wrong', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => quiet.mockRestore());
    const root = mkdtempSync(path.join(os.tmpdir(), 'marge-library-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    const first = await boot({}, root);
    const ann = await first.reader('ann');
    await first.push(ann, [book('b1', 'One')]);
    await first.close();

    const wrong = await boot({ libraryMasterKey: crypto.randomBytes(32).toString('base64') }, root);
    expect((await wrong.call('/api/library/changes', ann)).status).toBe(503);
    const enable = await wrong.call('/api/library', {
      method: 'POST',
      token: ann.token,
      body: JSON.stringify({ user_id: ann.id }),
    });
    expect(enable.status).toBe(503);
    await wrong.close();

    const right = await boot({}, root);
    expect((await right.changes(ann)).records[0].data).toEqual({ title: 'One' });
  });

  it('opens a sealed value only with the same key, place and bytes', () => {
    const key = parseMasterKey(MASTER)!;
    const sealed = seal(key, Buffer.from('hello'), 'here');
    expect(unseal(key, sealed, 'here').toString()).toBe('hello');
    expect(() => unseal(key, sealed, 'there')).toThrow();
    expect(() => unseal(crypto.randomBytes(32), sealed, 'here')).toThrow();
    sealed[sealed.length - 1] ^= 1;
    expect(() => unseal(key, sealed, 'here')).toThrow();
  });
});

describe('with R2', () => {
  it('refuses new books and circle files once all storage is used, and keeps what is there', async () => {
    const s = await boot({ storageLimitBytes: 3000 });
    const ann = await s.reader('ann');
    const ben = await s.reader('ben');
    const pkg = await s.upload(ann, 'b1', Buffer.alloc(2000, 1));
    const blob = (name: string, size: number) =>
      s.call(`/api/blobs/${name}`, { method: 'PUT', token: ben.token, body: new Uint8Array(size) });
    const refused = await s.startUpload(ben, 'b2', Buffer.alloc(1500, 2));
    expect(refused.status).toBe(507);
    expect(await refused.json()).toMatchObject({ code: 'STORAGE_FULL' });
    expect((await blob('memo-1', 1500)).status).toBe(507);
    expect((await blob('memo-2', 900)).status).toBe(200);
    expect((await blob('memo-3', 200)).status).toBe(507);
    // Asking for a book that is already here takes no room.
    expect((await s.startUpload(ann, 'b1', Buffer.alloc(2000, 1))).status).toBe(200);
    expect((await s.call(`/api/library/books/${pkg}/parts/0`, ann)).status).toBe(200);
  });

  it('stores sealed parts under library/ and never serves them from the shared route', async () => {
    const objects = new Map<string, Buffer>();
    const r2 = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const key = req.url!;
        if (req.method === 'PUT') objects.set(key, Buffer.concat(chunks));
        const found = objects.get(key);
        if (req.method === 'DELETE') objects.delete(key);
        res.writeHead(req.method === 'GET' && !found ? 404 : 200);
        res.end(req.method === 'GET' ? found : undefined);
      });
    });
    await new Promise<void>((resolve) => r2.listen(0, resolve));
    cleanups.push(() => new Promise<void>((resolve) => r2.close(() => resolve())));
    const { port } = r2.address() as { port: number };
    const s = await boot({
      r2Config: {
        endpoint: `http://127.0.0.1:${port}`,
        bucket: 'books',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      },
    });
    const ann = await s.reader('ann');
    const bytes = Buffer.from('plain words '.repeat(100));
    const pkg = await s.upload(ann, 'b1', bytes);
    // Real slashes: an encoded one is signed differently and lands under another name.
    expect([...objects.keys()]).toEqual([`/books/library/${pkg}/0`]);
    expect([...objects.values()][0].includes('plain words')).toBe(false);
    const back = await s.call(`/api/library/books/${pkg}/parts/0`, ann);
    expect(Buffer.from(await back.arrayBuffer()).equals(bytes)).toBe(true);
    for (const name of [`library%2F${pkg}%2F0`, `library/${pkg}/0`, '0']) {
      expect((await s.call(`/api/blobs/${name}`, ann)).status).toBe(404);
    }
    await s.call('/api/library', { ...ann, method: 'DELETE' });
    await vi.waitFor(() => expect(objects.size).toBe(0));
  });
});
