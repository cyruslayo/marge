import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaceRelay, type RelayStorage } from '../../cloudflare/placeRelay';
import { createMargeServer } from '../../server/index';
import { LIBRARY_PART_BYTES } from '../core/librarySync/protocol';
import type { CanonicalDocument } from '../core/types';
import { saveSyncedCover, shrinkCover } from './libraryCover';
import {
  downloadedParts,
  forgetParts,
  packBook,
  savePart,
  unpackBook,
  type FileStore,
} from './libraryFiles';
import { createLibraryApi } from './libraryApi';
import { createLibrarySync, type LibrarySync, type LibrarySyncState } from './librarySync';
import { runLibraryOperation, type LibraryDb } from './librarySyncStorage';
import {
  buildClearDocumentTombstoneSql,
  buildDeleteDocumentSql,
  buildInitProgressSql,
  buildMarkCircleBookSql,
  buildPurgeDocumentSqls,
  buildRestoreDocumentSql,
  buildSavePositionSql,
  buildStampDetailsEditedSql,
  buildTouchOpenedSql,
  buildUpdateDocumentTitleSql,
  buildUpdateProgressSql,
  buildUpdateReadingStatsSql,
  buildUpsertDocumentMetaSql,
  buildUpsertDocumentSql,
  runSchemaMigrations,
  type SqlQuery,
} from './storageSchema';

/**
 * The real engine, device SQL, book files and HTTP server together. Only the browser's file
 * system is replaced, by a map.
 */

let server: ReturnType<typeof createMargeServer>;
let base = '';
let root = '';
let clock = 1_800_000_000_000;
/** The real place relay, as Cloudflare runs it in front of the server. Off unless a test starts it. */
let relay: PlaceRelay | null = null;

function startRelay(): Map<string, unknown> {
  const saved = new Map<string, unknown>();
  const storage: RelayStorage = {
    get: async <T>(key: string) => structuredClone(saved.get(key)) as T | undefined,
    put: async (key, value) => void saved.set(key, structuredClone(value)),
    delete: async (key) => saved.delete(key),
    list: async <T>({ prefix }: { prefix: string }) =>
      new Map([...saved].filter(([key]) => key.startsWith(prefix))) as Map<string, T>,
  };
  relay = new PlaceRelay(storage, 'relay-test-key');
  return saved;
}

afterEach(() => {
  relay = null;
});

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'marge-library-sync-'));
  server = createMargeServer({
    dbPath: ':memory:',
    blobsDir: root,
    requireAuth: true,
    rateLimitPerMinute: 0,
    libraryMasterKey: crypto.randomBytes(32).toString('base64'),
  });
  base = `http://127.0.0.1:${await server.start(0)}`;
});

afterAll(async () => {
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

interface Account {
  id: string;
  token: string;
}

let accounts = 0;
function newAccount(): Account {
  const user = server.repo.upsertUserByEmail({ email: `reader${accounts++}@example.test` });
  const token = crypto.randomBytes(16).toString('hex');
  server.repo.createSession(user.id, crypto.createHash('sha256').update(token).digest('hex'));
  return { id: user.id, token };
}

function makeBook(id: string, options: { title?: string; imageBytes?: number } = {}) {
  const image = options.imageBytes ? crypto.randomBytes(options.imageBytes) : null;
  const doc: CanonicalDocument = {
    cts_hash: id,
    shingle_signature: [1, 2, 3],
    title: options.title ?? `Title of ${id}`,
    author: 'An Author',
    total_blocks: 1000,
    blocks: [{ block_index: 0, text: `Text of ${id}`, normalized_text: '', chapter_index: 0 }],
    ...(image
      ? {
          assets: {
            img_0: { id: 'img_0', opfs_path: `/assets/${id}/img_0`, mime_type: 'image/png' },
          } as unknown as CanonicalDocument['assets'],
        }
      : {}),
  };
  return { doc, image };
}

type Fault = (url: string, method: string) => 'drop' | 'lose-reply' | null;

class Device {
  db = new DatabaseSync(':memory:');
  files = new Map<string, Uint8Array>();
  sync!: LibrarySync;
  state!: LibrarySyncState;
  fault: Fault = () => null;
  /** Answers in place of the server. */
  reply: (url: string, method: string) => Response | null = () => null;
  requests: string[] = [];
  /** Holds a request back until it resolves. */
  wait: (url: string, method: string) => Promise<void> = async () => {};
  elsewhere: Array<{ cts_hash: string; block_index: number }> = [];
  fromHost = new Set<string>();
  originUnknown = false;
  account!: Account;

  constructor(account: Account) {
    runSchemaMigrations({
      exec: (arg: unknown) => {
        if (typeof arg === 'string') return this.db.exec(arg);
        const opts = arg as { sql: string; bind?: never[]; returnValue?: string };
        const stmt = this.db.prepare(opts.sql);
        return opts.returnValue === 'resultRows'
          ? stmt.all(...(opts.bind ?? []))
          : stmt.run(...(opts.bind ?? []));
      },
    });
    this.signIn(account);
  }

  /** Starts the engine afresh, as a reload or a new account does. */
  signIn(account: Account): void {
    this.sync?.stop();
    this.account = account;
    const db: LibraryDb = {
      query: (sql, params = []) => this.db.prepare(sql).all(...params) as Record<string, unknown>[],
      run: (sql, params = []) => void this.db.prepare(sql).run(...params),
      transaction: (fn) => {
        this.db.exec('BEGIN');
        try {
          const result = fn();
          this.db.exec('COMMIT');
          return result;
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
      },
    };
    const files: FileStore = {
      read: async (p) => this.files.get(p) ?? null,
      write: async (p, bytes) => void this.files.set(p, bytes.slice()),
      removeFolder: async (p) => {
        for (const key of [...this.files.keys()]) if (key.startsWith(`${p}/`)) this.files.delete(key);
      },
    };
    const request = (async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      await this.wait(input, method);
      const fault = this.fault(input, method);
      if (fault === 'drop') throw new TypeError('Failed to fetch');
      const instead = this.reply(input, method);
      if (instead) {
        this.requests.push(`${method} ${input}`);
        return instead;
      }
      const { credentials: _c, cache: _k, keepalive: _a, ...rest } = init;
      const seen = () =>
        new Request(`https://marge.example${input}`, {
          method,
          headers: {
            ...(init.headers as Record<string, string>),
            cookie: `marge_session=${this.account.token}`,
          },
          body: method === 'POST' ? (init.body as string) : undefined,
        });
      if (relay && input === '/api/library/places') {
        const answer = await relay.handle(seen(), clock);
        this.requests.push(`${method} ${input}`);
        if (fault === 'lose-reply') throw new TypeError('Failed to fetch');
        return answer;
      }
      const res = await fetch(`${base}${input}`, {
        ...rest,
        headers: {
          ...(init.headers as Record<string, string>),
          Authorization: `Bearer ${this.account.token}`,
        },
      });
      this.requests.push(`${method} ${input}`);
      await relay?.watch(seen(), res, clock);
      if (fault === 'lose-reply') {
        await res.arrayBuffer();
        throw new TypeError('Failed to fetch');
      }
      return res;
    }) as typeof fetch;
    this.sync = createLibrarySync({
      userId: account.id,
      storage: { library: async (op, input) => runLibraryOperation(db, op, input) },
      media: {
        packBook: (i) => packBook(files, i),
        makeCover: (i) => shrinkCover(files, i),
        saveCover: (i) => saveSyncedCover(files, i),
        downloadedParts: (i) => downloadedParts(files, i),
        savePart: (i) => savePart(files, i),
        unpackBook: (i) => unpackBook(files, i),
        forgetParts: (id) => forgetParts(files, id),
      },
      api: createLibraryApi(request),
      isFromCircleHost: async (id) => (this.originUnknown ? null : this.fromHost.has(id)),
      onLibraryChanged: () => {},
      onElsewhere: (places) => this.elsewhere.push(...places),
      onInstalled: () => {},
      onState: (state) => {
        this.state = state;
      },
    });
  }

  run(...queries: SqlQuery[]): void {
    for (const q of queries) this.db.prepare(q.sql).run(...q.params);
  }

  /** What an import does, in the same order as the app. */
  add(book: ReturnType<typeof makeBook>, fromCircle = false): void {
    const { doc, image } = book;
    const id = doc.cts_hash;
    this.files.set(`/docs/${id}.cts.json`, new TextEncoder().encode(JSON.stringify(doc)));
    if (image) this.files.set(`/assets/${id}/img_0`, new Uint8Array(image));
    this.run(
      buildClearDocumentTombstoneSql(id),
      buildUpsertDocumentSql(
        {
          cts_hash: id,
          title: doc.title,
          opfs_cts_path: `/docs/${id}.cts.json`,
          total_blocks: doc.total_blocks,
          shingle_signature: doc.shingle_signature,
        },
        ++clock
      ),
      buildInitProgressSql(id, clock),
      buildUpsertDocumentMetaSql({ cts_hash: id, author: doc.author, language: null })
    );
    if (fromCircle) this.run(buildMarkCircleBookSql(id));
  }

  open(id: string): void {
    this.run(buildTouchOpenedSql(id, ++clock));
  }

  read(id: string, block: number): void {
    clock += 1000;
    this.run(
      buildSavePositionSql(
        { cts_hash: id, chapter_index: Math.floor(block / 100), block_index: block, chapter_ratio: 0.5 },
        clock
      ),
      buildUpdateReadingStatsSql({ cts_hash: id, progress_pct: block / 10, now: clock }),
      buildUpdateProgressSql({ cts_hash: id, high_water_block: block, high_water_offset: 3 }, clock)
    );
  }

  rename(id: string, title: string): void {
    this.run(buildUpdateDocumentTitleSql(id, title), buildStampDetailsEditedSql(id, ++clock));
  }

  remove(id: string): void {
    this.run(buildDeleteDocumentSql(id, clock));
  }

  purge(id: string): void {
    this.run(...buildPurgeDocumentSqls(id));
    for (const key of [...this.files.keys()]) if (key.includes(id)) this.files.delete(key);
  }

  book(id: string) {
    const row = this.db
      .prepare(
        `SELECT d.title, d.created_at, p.high_water_block AS far, s.block_index AS page, m.progress_pct AS pct
         FROM documents d LEFT JOIN reading_progress p USING (cts_hash)
         LEFT JOIN reading_position s USING (cts_hash) LEFT JOIN document_meta m USING (cts_hash)
         WHERE d.cts_hash = ? AND d.cts_hash NOT IN (SELECT cts_hash FROM deleted_documents)`
      )
      .get(id);
    return row ? { ...row } : null;
  }

  async turnOn(addBooks = true): Promise<void> {
    const question = await this.sync.question();
    expect(question).not.toBeNull();
    await this.sync.turnOn(question!, addBooks ? 'add' : 'keep');
    await this.sync.sync();
  }
}

/** A book on the web, and the installed app signed in to the same account without it yet. */
async function webAndApp(download = true) {
  const me = newAccount();
  const web = new Device(me);
  web.add(makeBook('b'));
  await web.turnOn();
  const app = new Device(me);
  await app.turnOn();
  if (download) await app.sync.download('b');
  return { me, web, app };
}
/** Everything that needs the sleeping server fails; only the relay answers. */
const asleep: Fault = (url) => (url === '/api/library/places' ? null : 'drop');

const cloudIds = (d: Device) => d.state.shelf!.cloud.map((b) => b.cts_hash).sort();

describe('moving to another device', () => {
  it('carries the shelf, the book and the page over', async () => {
    const me = newAccount();
    const safari = new Device(me);
    const book = makeBook('moving', { imageBytes: LIBRARY_PART_BYTES + 100 });
    safari.add(book);
    safari.open('moving');
    safari.read('moving', 420);
    await safari.turnOn();
    expect(safari.state.phase).toBe('synced');

    const app = new Device(me);
    const question = await app.sync.question();
    expect(question).toEqual({ existing: true, books: [], unsettled: [] });
    await app.sync.turnOn(question!, 'add');
    await app.sync.sync();
    expect(app.state.shelf!.cloud).toMatchObject([
      { cts_hash: 'moving', title: 'Title of moving', author: 'An Author', progress_pct: 42 },
    ]);
    expect(app.book('moving')).toBeNull();

    expect(await app.sync.download('moving')).toBe(true);
    expect(app.book('moving')).toEqual(safari.book('moving'));
    // Compared as buffers: toEqual walks megabytes one number at a time.
    expect(book.image!.equals(app.files.get('/assets/moving/img_0')!)).toBe(true);
    expect(app.state.shelf!.cloud).toEqual([]);
    expect([...app.files.keys()].some((k) => k.startsWith('/library-parts'))).toBe(false);

    // Settled: another round has nothing to send.
    app.requests = [];
    await app.sync.sync();
    expect(app.requests.filter((r) => !r.endsWith('/places'))).toHaveLength(1);
  });

  it('follows the reader back and forth', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    a.read('b', 100);
    await a.turnOn();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    b.read('b', 300);
    b.read('b', 250);
    await b.sync.sync();
    await a.sync.sync();
    expect(a.book('b')).toMatchObject({ page: 250, far: 300 });
    expect(a.elsewhere).toEqual([{ cts_hash: 'b', block_index: 250 }]);
  });

  it('does not let a device that was only opened pull the reader back', async () => {
    const me = newAccount();
    const phone = new Device(me);
    phone.add(makeBook('b'));
    phone.read('b', 100);
    await phone.turnOn();
    const laptop = new Device(me);
    await laptop.turnOn();
    await laptop.sync.download('b');
    phone.read('b', 500);
    await phone.sync.sync();
    // Later, but only the old page settling on screen.
    laptop.open('b');
    laptop.read('b', 101);
    await laptop.sync.sync();
    await phone.sync.sync();
    expect(laptop.book('b')).toMatchObject({ page: 500, far: 500 });
    expect(phone.book('b')).toMatchObject({ page: 500, far: 500 });
  });

  it('uploads one book added on two devices once, and joins their places', async () => {
    const me = newAccount();
    const a = new Device(me);
    const b = new Device(me);
    a.add(makeBook('same'));
    a.read('same', 700);
    b.add(makeBook('same'));
    b.read('same', 200);
    await a.turnOn();
    await b.turnOn();
    await a.sync.sync();
    expect(b.requests.some((r) => r.startsWith('PUT'))).toBe(false);
    expect(a.book('same')).toMatchObject({ page: 200, far: 700 });
    expect(b.book('same')).toMatchObject({ page: 200, far: 700 });
  });
});

describe('details the reader edits', () => {
  it('keeps the latest edit, and never lets an import undo one', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    await a.turnOn();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    a.rename('b', 'First');
    b.rename('b', 'Second');
    await b.sync.sync();
    await a.sync.sync();
    await b.sync.sync();
    expect([a.book('b')!.title, b.book('b')!.title]).toEqual(['Second', 'Second']);

    a.add(makeBook('b'));
    await a.sync.sync();
    expect(a.book('b')!.title).toBe('Second');

    b.remove('b');
    b.purge('b');
    await b.sync.sync();
    b.add(makeBook('b'));
    await b.sync.sync();
    await a.sync.sync();
    expect([a.book('b')!.title, b.book('b')!.title]).toEqual(['Second', 'Second']);
  });

  it('keeps a copy of a title that lost with no way to tell which was later', async () => {
    const me = newAccount();
    const a = new Device(me);
    const b = new Device(me);
    a.add(makeBook('b', { title: 'Synced' }));
    b.add(makeBook('b', { title: 'Typed long ago' }));
    await a.turnOn();
    await b.turnOn();
    expect(b.book('b')!.title).toBe('Synced');
    const kept = b.db.prepare('SELECT data FROM library_kept').all() as Array<{ data: string }>;
    expect(JSON.parse(kept[0].data).title).toBe('Typed long ago');
  });
});

describe('removing a book', () => {
  it('takes it off this device only, and can put it back at the same page', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    a.read('b', 321);
    await a.turnOn();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');

    b.remove('b');
    await b.sync.sync();
    // While Undo is still offered it must not come back by itself.
    expect(cloudIds(b)).toEqual([]);
    b.purge('b');
    await b.sync.sync();
    expect(cloudIds(b)).toEqual([]);
    expect(b.state.shelf!.removed).toEqual([{ cts_hash: 'b', title: 'Title of b' }]);
    await a.sync.sync();
    expect(a.book('b')).toMatchObject({ page: 321 });

    await b.sync.putBack('b');
    expect(cloudIds(b)).toEqual(['b']);
    await b.sync.download('b');
    expect(b.book('b')).toMatchObject({ page: 321, far: 321 });
  });

  it('treats Undo as if nothing happened', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    a.read('b', 50);
    await a.turnOn();
    a.remove('b');
    await a.sync.sync();
    a.run(buildRestoreDocumentSql('b'));
    a.read('b', 80);
    await a.sync.sync();
    expect(a.book('b')).toMatchObject({ page: 80 });
    expect(a.state.shelf!.removed).toEqual([]);
  });
});

describe('interruptions', () => {
  it('resumes an upload after a reload, sending only what is missing', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('big', { imageBytes: LIBRARY_PART_BYTES * 3 }));
    let parts = 0;
    a.fault = (url, method) => (method === 'PUT' && url.includes('/parts/') && ++parts > 2 ? 'drop' : null);
    await a.turnOn();
    expect(a.state.phase).toBe('offline');

    // The other device sees the book but cannot open it yet.
    const b = new Device(me);
    await b.turnOn();
    expect(b.state.shelf!.cloud).toMatchObject([{ cts_hash: 'big', package_id: null }]);
    expect(await b.sync.download('big')).toBe(false);
    expect(b.book('big')).toBeNull();

    a.fault = () => null;
    a.requests = [];
    a.signIn(me);
    await a.sync.sync();
    expect(a.requests.filter((r) => r.startsWith('PUT')).map((r) => r.split('/').pop())).toEqual(['2', '3']);
    await b.sync.sync();
    expect(await b.sync.download('big')).toBe(true);
  });

  it('resumes a download after a reload, and never shows the book early', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('big', { imageBytes: LIBRARY_PART_BYTES * 3 }));
    await a.turnOn();
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const b = new Device(me);
    await b.turnOn();
    b.fault = (url) => (url.endsWith('/parts/2') ? 'drop' : null);
    expect(await b.sync.download('big')).toBe(false);
    expect(b.book('big')).toBeNull();
    expect(b.files.has('/docs/big.cts.json')).toBe(false);
    expect(b.state.failed.big).toMatch(/carry on/);

    // One saved part goes bad on disk.
    const saved = [...b.files.keys()].find((k) => k.endsWith('/1'))!;
    b.files.get(saved)![0] ^= 1;
    b.fault = () => null;
    b.requests = [];
    b.signIn(me);
    await b.sync.sync();
    expect(await b.sync.download('big')).toBe(true);
    expect(
      b.requests.filter((r) => r.includes('/parts/')).map((r) => r.split('/').pop())
    ).toEqual(['1', '2', '3']);
    quiet.mockRestore();
  });

  it('survives a reply that never arrives', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    await a.turnOn();
    a.read('b', 100);
    a.fault = (url, method) => (method === 'POST' && url.endsWith('/changes') ? 'lose-reply' : null);
    await a.sync.sync();
    a.fault = () => null;
    a.read('b', 200);
    await a.sync.sync();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    expect(b.book('b')).toMatchObject({ page: 200 });
    expect(a.book('b')).toMatchObject({ page: 200 });
  });

  it('keeps a page turned while the previous one is being sent', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    await a.turnOn();
    a.read('b', 100);
    let turned = false;
    a.fault = (url, method) => {
      if (method === 'POST' && url.endsWith('/changes') && !turned) {
        turned = true;
        a.read('b', 200);
      }
      return null;
    };
    await a.sync.sync();
    a.fault = () => null;
    await a.sync.sync();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    expect(turned).toBe(true);
    expect(a.book('b')).toMatchObject({ page: 200, far: 200 });
    expect(b.book('b')).toMatchObject({ page: 200, far: 200 });
  });

  it('sends everything again when the server lost its latest changes', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    await a.turnOn();
    a.rename('b', 'Mine');
    a.read('b', 400);
    await a.sync.sync();
    // A restore from a backup made before any of it.
    const internals = server.repo.library;
    const { library_id } = a.state.account!;
    expect(internals.getLibrary(me.id)!.library_id).toBe(library_id);
    const db = a.db.prepare('SELECT cursor FROM library_accounts').get() as { cursor: number };
    a.db.prepare('UPDATE library_accounts SET cursor = ?').run(db.cursor + 10_000_000);
    a.db.prepare("UPDATE library_records SET seq = seq + 10000000 WHERE kind = 'book'").run();
    a.db.prepare("INSERT INTO library_records VALUES (?, 'place', 'lost', 5, '{}')").run(me.id);
    await a.sync.sync();
    expect(a.book('b')).toMatchObject({ title: 'Mine', page: 400 });
    expect(a.state.phase).toBe('synced');
    expect(a.state.account!.cursor).toBe(internals.getLibrary(me.id)!.last_seq);
  });
});

describe('leaving the server asleep', () => {
  it('does not wake it for every page turn, but sends the place when the reader leaves', async () => {
    const a = new Device(newAccount());
    // Cloudflare answers these itself. Here there is no relay, so the place goes to the server.
    const wakes = () => a.requests.filter((r) => !r.endsWith('/places'));
    a.add(makeBook('b'));
    await a.turnOn();
    a.requests.length = 0;
    a.read('b', 50);
    await a.sync.tick();
    expect(wakes()).toEqual([]);
    a.rename('b', 'Edited');
    await a.sync.tick();
    expect(wakes().length).toBeGreaterThan(0);
    a.read('b', 90);
    a.requests.length = 0;
    await a.sync.tick('leaving');
    expect(a.requests).toContain('POST /api/library/changes');
    // Nothing new, and only a moment ago: opening the app again asks for nothing.
    a.requests.length = 0;
    await a.sync.tick('back');
    expect(wakes()).toEqual([]);
  });

  it('stops asking about a book there is no room for, and says so', async () => {
    const a = new Device(newAccount());
    await a.turnOn();
    a.reply = (url, method) =>
      method === 'POST' && url.endsWith('/books')
        ? Response.json({ error: 'No room', code: 'STORAGE_FULL' }, { status: 507 })
        : null;
    a.add(makeBook('b'));
    await a.sync.sync();
    expect(a.state.phase).toBe('no-room');
    a.requests.length = 0;
    await a.sync.tick();
    expect(a.requests).toEqual([]);
    // The reader's place still syncs, and the reason stays on screen.
    a.read('b', 50);
    await a.sync.sync();
    expect(a.requests).toContain('POST /api/library/changes');
    expect(a.requests).not.toContain('POST /api/library/books');
    expect(a.state.phase).toBe('no-room');

    a.reply = () => null;
    a.signIn(a.account);
    await a.sync.sync();
    expect(a.state.phase).toBe('synced');
  });

  it('waits as long as it was told to when the server rests', async () => {
    const a = new Device(newAccount());
    a.add(makeBook('b'));
    await a.turnOn();
    a.reply = () =>
      Response.json(
        { error: 'Resting', code: 'SERVER_RESTING' },
        { status: 503, headers: { 'Retry-After': '3600' } }
      );
    a.read('b', 50);
    await a.sync.sync();
    expect(a.state.phase).toBe('unavailable');
    a.requests.length = 0;
    await a.sync.sync();
    expect(a.requests).toEqual([]);
  });
});

describe('carrying on from the same page', () => {
  let saved: Map<string, unknown>;
  beforeEach(() => {
    saved = startRelay();
  });

  it('opens a book first read on the web at that page in the app', async () => {
    const { web, app } = await webAndApp(false);
    web.open('b');
    web.read('b', 420);
    // The phone freezes the page before the server is up. The relay has already answered.
    web.fault = asleep;
    await web.sync.tick('leaving');
    app.fault = asleep;
    await app.sync.tick('back');
    expect(app.state.shelf!.cloud).toMatchObject([{ cts_hash: 'b', progress_pct: 42 }]);
    app.fault = () => null;
    expect(await app.sync.download('b')).toBe(true);
    expect(app.book('b')).toMatchObject({ page: 420, far: 420, pct: 42 });
  });

  it('carries on while the other device still has the book open', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 420);
    await web.sync.tick('reading');
    app.fault = asleep;
    await app.sync.tick('back');
    expect(app.book('b')).toMatchObject({ page: 420 });
  });

  it('follows the reader back and forth many times without waking the server', async () => {
    const { web, app } = await webAndApp();
    web.requests = [];
    app.requests = [];
    for (const [i, page] of [100, 250, 240, 600].entries()) {
      const [here, there] = i % 2 ? [app, web] : [web, app];
      here.read('b', page);
      await here.sync.tick('leaving');
      await there.sync.tick('back');
      expect(there.book('b')).toMatchObject({ page });
    }
    expect(new Set([...web.requests, ...app.requests])).toEqual(new Set(['POST /api/library/places']));
  });

  it('is not undone by opening the book elsewhere', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 420);
    app.open('b');
    await app.sync.tick('leaving');
    await web.sync.tick('back');
    expect(web.book('b')).toMatchObject({ page: 420 });
  });

  it('repairs a first page that an earlier version saved over the real place', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 420);
    app.open('b');
    app.read('b', 0);
    await app.sync.tick('leaving');
    await web.sync.tick('back');
    await app.sync.tick('back');
    expect(web.book('b')).toMatchObject({ page: 420 });
    expect(app.book('b')).toMatchObject({ page: 420 });
  });

  it('repairs it without the relay too', async () => {
    relay = null;
    const { web, app } = await webAndApp();
    web.read('b', 420);
    app.read('b', 0);
    await app.sync.sync();
    await web.sync.sync();
    await app.sync.sync();
    expect(web.book('b')).toMatchObject({ page: 420 });
    expect(app.book('b')).toMatchObject({ page: 420 });
  });

  it('lets the reader start the book again', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 800);
    await web.sync.tick('leaving');
    await app.sync.tick('back');
    app.read('b', 0);
    await app.sync.tick('leaving');
    await web.sync.tick('back');
    expect(web.book('b')).toMatchObject({ page: 0, far: 800 });
  });

  it('does not take an old note for news after a full sync', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 300);
    await web.sync.tick('leaving');
    app.fault = (url) => (url === '/api/library/places' ? 'drop' : null);
    app.read('b', 500);
    await app.sync.sync();
    app.fault = () => null;
    app.signIn(app.account);
    await app.sync.exchangePlaces();
    expect(app.book('b')).toMatchObject({ page: 500 });
    await web.sync.tick('back');
    expect(web.book('b')).toMatchObject({ page: 500 });
  });

  it('sends a place read offline once there is a connection, and keeps the latest', async () => {
    const { web, app } = await webAndApp();
    app.fault = () => 'drop';
    app.read('b', 200);
    await app.sync.tick('leaving');
    web.read('b', 350);
    await web.sync.tick('leaving');
    app.fault = () => null;
    await app.sync.tick('back');
    expect(app.book('b')).toMatchObject({ page: 350 });
    app.fault = () => 'drop';
    app.read('b', 380);
    await app.sync.tick('leaving');
    app.fault = () => null;
    await app.sync.sync();
    await web.sync.tick('back');
    expect(web.book('b')).toMatchObject({ page: 380 });
  });

  it('passes the place on in the middle of a long upload', async () => {
    const { web, app } = await webAndApp();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    web.add(makeBook('big'));
    let started = () => {};
    const uploading = new Promise<void>((resolve) => (started = resolve));
    web.wait = async (url, method) => {
      if (method === 'POST' && url === '/api/library/books') {
        started();
        await held;
      }
    };
    const syncing = web.sync.sync();
    await uploading;
    web.read('b', 420);
    await web.sync.tick('leaving');
    await app.sync.tick('back');
    expect(app.book('b')).toMatchObject({ page: 420 });
    release();
    await syncing;
  });

  it('offers the newer page to a book that is open', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 420);
    await web.sync.tick('leaving');
    app.elsewhere = [];
    await app.sync.tick('back');
    expect(app.elsewhere).toEqual([{ cts_hash: 'b', block_index: 420 }]);
    // Its own place coming back is not news.
    app.elsewhere = [];
    app.read('b', 500);
    await app.sync.tick('leaving');
    await app.sync.tick('back');
    expect(app.elsewhere).toEqual([]);
  });

  it('falls back to the server where the relay does not know the reader', async () => {
    const { web, app } = await webAndApp();
    for (const key of [...saved.keys()]) saved.delete(key);
    web.read('b', 420);
    web.requests = [];
    await web.sync.tick('leaving');
    expect(web.requests).toContain('POST /api/library/changes');
    await app.sync.sync();
    expect(app.book('b')).toMatchObject({ page: 420 });
  });

  it('keeps nothing readable, and forgets everything with the synced copy', async () => {
    const { web, app } = await webAndApp();
    web.read('b', 420);
    await web.sync.tick('leaving');
    const stored = [...saved].map(([key, value]) => {
      const sealed = value as { data?: ArrayBuffer };
      return key + (sealed.data ? Buffer.from(sealed.data).toString('latin1') : JSON.stringify(value));
    });
    expect(stored.join()).not.toMatch(/block_index|far_block/);
    expect(stored.join()).not.toContain(web.account.token);
    await web.sync.turnOff(true);
    expect([...saved.keys()].some((key) => key.startsWith('marge:places:'))).toBe(false);
    // The other device cannot bring it back.
    app.read('b', 500);
    await app.sync.tick('leaving');
    expect(app.state.phase).toBe('deleted');
    expect([...saved.keys()].some((key) => key.startsWith('marge:places:'))).toBe(false);
  });

  it('gets every place again after sync is turned off and on', async () => {
    const { web, app } = await webAndApp();
    await app.sync.turnOff(false);
    web.read('b', 420);
    await web.sync.tick('leaving');
    await app.sync.turnOn(await app.sync.describe(), 'add');
    await app.sync.sync();
    expect(app.book('b')).toMatchObject({ page: 420 });
  });

  it('refuses a reader who names a library that is not theirs', async () => {
    const mine = await webAndApp(false);
    mine.web.read('b', 420);
    await mine.web.sync.tick('leaving');
    const before = structuredClone([...saved]);
    const library = mine.web.state.account!.library_id!;
    const thief = newAccount();
    const headers = { 'x-marge-library': library, 'Content-Type': 'application/json' };
    const as = (path: string, method: string, body?: string) =>
      new Request(`https://marge.example${path}`, {
        method,
        body,
        headers: { ...headers, cookie: `marge_session=${thief.token}` },
      });
    // With and without a library of their own.
    for (const own of [false, true]) {
      if (own) await new Device(thief).turnOn();
      for (const [path, method, body] of [
        ['/api/library', 'GET'],
        ['/api/library', 'POST', JSON.stringify({ user_id: thief.id })],
        ['/api/library/changes?since=0', 'GET'],
        ['/api/library/changes', 'POST', '{"records":[]}'],
        ['/api/library', 'DELETE'],
      ]) {
        const res = await fetch(`${base}${path}`, {
          method,
          body,
          headers: { ...headers, Authorization: `Bearer ${thief.token}` },
        });
        await relay!.watch(as(path, method, body), res, clock);
        const answer = await relay!.handle(
          as('/api/library/places', 'POST', '{"since":0,"places":[]}'),
          clock
        );
        expect([path, method, answer.status]).toEqual([path, method, 401]);
      }
    }
    const after = new Map(saved);
    for (const [key, value] of before) expect(after.get(key)).toEqual(value);
  });

  it('never mixes two accounts', async () => {
    const mine = await webAndApp();
    const theirs = await webAndApp();
    mine.web.read('b', 420);
    await mine.web.sync.tick('leaving');
    await theirs.app.sync.tick('back');
    expect(theirs.app.book('b')).toMatchObject({ page: null });
  });
});

describe('accounts and circles', () => {
  it('never sends one account’s books to another', async () => {
    const ann = newAccount();
    const bob = newAccount();
    const shared = new Device(ann);
    shared.add(makeBook('anns'));
    await shared.turnOn();

    shared.signIn(bob);
    const question = await shared.sync.question();
    expect(question!.books).toMatchObject([{ cts_hash: 'anns', other_account: true }]);
    await shared.sync.turnOn(question!, 'keep');
    await shared.sync.sync();
    shared.add(makeBook('bobs'));
    await shared.sync.sync();

    const bobsPhone = new Device(bob);
    await bobsPhone.turnOn();
    expect(cloudIds(bobsPhone)).toEqual(['bobs']);

    // Ann comes back: Bob's book stays out of hers, without asking her again.
    shared.signIn(ann);
    expect(await shared.sync.question()).toBeNull();
    await shared.sync.sync();
    expect(shared.state.shelf!.skipped).toMatchObject([{ cts_hash: 'bobs', reason: 'account' }]);
    const annsPhone = new Device(ann);
    await annsPhone.turnOn();
    expect(cloudIds(annsPhone)).toEqual(['anns']);
  });

  it('writes nothing when the session changes to another account mid-way', async () => {
    const ann = newAccount();
    const bob = newAccount();
    const device = new Device(ann);
    device.add(makeBook('anns'));
    await device.turnOn();
    const bobs = new Device(bob);
    await bobs.turnOn();
    device.read('anns', 10);
    // Another tab signed in as Bob; this one still thinks it is Ann.
    device.account = bob;
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await device.sync.sync();
    quiet.mockRestore();
    await bobs.sync.sync();
    expect(cloudIds(bobs)).toEqual([]);
    // Nor does it mistake his library for hers having been deleted.
    expect(device.state.phase).toBe('signin');
    device.account = ann;
    await device.sync.sync();
    expect(device.state.phase).toBe('synced');
  });

  it('keeps a circle host’s manuscript on the device', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('marked'), true);
    a.add(makeBook('older'));
    a.fromHost.add('older');
    a.add(makeBook('mine'));
    await a.turnOn();
    a.add(makeBook('later'));
    a.originUnknown = true;
    await a.sync.sync();
    const b = new Device(me);
    await b.turnOn();
    expect(cloudIds(b)).toEqual(['mine']);
    a.originUnknown = false;
    await a.sync.sync();
    await b.sync.sync();
    expect(cloudIds(b)).toEqual(['later', 'mine']);
  });

  it('does not upload a book of unknown origin the reader chose to keep here', async () => {
    const me = newAccount();
    const first = new Device(me);
    await first.turnOn();
    const a = new Device(me);
    a.add(makeBook('unknown'));
    a.originUnknown = true;
    expect(await a.sync.question()).toMatchObject({ books: [], unsettled: ['unknown'] });
    await a.turnOn(false);
    a.originUnknown = false;
    await a.sync.sync();
    await first.sync.sync();
    expect(cloudIds(first)).toEqual([]);
  });

  it('respects "keep them on this device only"', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('private'));
    await a.turnOn(false);
    a.add(makeBook('new'));
    await a.sync.sync();
    const b = new Device(me);
    await b.turnOn();
    expect(cloudIds(b)).toEqual(['new']);
    await a.sync.addBook('private');
    await a.sync.sync();
    await b.sync.sync();
    expect(cloudIds(b)).toEqual(['new', 'private']);
  });
});

describe('turning it off', () => {
  it('asks once, and sends nothing after "Not now"', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    expect(await a.sync.question()).toMatchObject({ existing: false });
    await a.sync.decline();
    a.requests = [];
    await a.sync.sync();
    expect(a.requests).toEqual([]);
    expect(await a.sync.question()).toBeNull();
  });

  it.each([false, true])('stops an upload in progress (deleting the copy: %s)', async (del) => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('one', { imageBytes: LIBRARY_PART_BYTES * 2 }));
    a.add(makeBook('two'));
    const phases = new Set<string>();
    let off: Promise<void> | null = null;
    a.fault = (_url, method) => {
      if (method === 'PUT') off ??= a.sync.turnOff(del).then(() => void phases.add(a.state.phase));
      return null;
    };
    await a.turnOn();
    await off;
    expect(off).not.toBeNull();
    expect([...phases]).toEqual(['off']);
    expect(a.state).toMatchObject({ phase: 'off', uploading: null });
    // The part already on its way may land. Nothing follows it.
    expect(a.requests.filter((r) => r.startsWith('PUT')).length).toBeLessThanOrEqual(1);
    expect(a.requests.some((r) => r.endsWith('/complete'))).toBe(false);
    expect(a.book('one')).not.toBeNull();
    a.requests = [];
    await a.sync.sync();
    expect(a.requests).toEqual([]);
  });

  it('starts cleanly when turned on again after deleting', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    a.read('b', 60);
    await a.turnOn();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    await a.sync.turnOff(true);
    b.read('b', 90);
    await b.sync.sync();
    expect(b.state.phase).toBe('deleted');

    await a.sync.turnOn(await a.sync.describe(), 'add');
    await a.sync.sync();
    await b.sync.turnOn(await b.sync.describe(), 'add');
    await b.sync.sync();
    await a.sync.sync();
    const c = new Device(me);
    await c.turnOn();
    expect(await c.sync.download('b')).toBe(true);
    for (const d of [a, b, c]) expect(d.book('b')).toMatchObject({ page: 90, far: 90 });
  });

  it('keeps every book on every device when the synced copy is deleted', async () => {
    const me = newAccount();
    const a = new Device(me);
    a.add(makeBook('b'));
    a.read('b', 60);
    await a.turnOn();
    const b = new Device(me);
    await b.turnOn();
    await b.sync.download('b');
    await a.sync.turnOff(true);
    expect(a.book('b')).toMatchObject({ page: 60 });
    // The other device must not fill it up again.
    b.read('b', 70);
    await b.sync.sync();
    expect(b.state.phase).toBe('deleted');
    // Still explained the next time the app looks.
    await b.sync.sync();
    expect(b.state.phase).toBe('deleted');
    expect(b.book('b')).toMatchObject({ page: 70 });
    expect(server.repo.library.getLibrary(me.id)).toBeNull();
  });
});

describe('any order of events', () => {
  it.each(['with', 'without'])('ends with the same library and the last page read, %s the relay', async (mode) => {
    const ids = ['x', 'y'];
    const step = fc.oneof(
      { weight: 5, arbitrary: fc.record({ do: fc.constant('read'), d: fc.nat(2), id: fc.constantFrom(...ids), n: fc.nat(900) }) },
      { weight: 2, arbitrary: fc.record({ do: fc.constant('rename'), d: fc.nat(2), id: fc.constantFrom(...ids), n: fc.nat(99) }) },
      { weight: 1, arbitrary: fc.record({ do: fc.constant('reimport'), d: fc.nat(2), id: fc.constantFrom(...ids), n: fc.nat(0) }) },
      { weight: 5, arbitrary: fc.record({ do: fc.constantFrom('sync', 'sync-lossy', 'sync-dropped'), d: fc.nat(2), id: fc.constant('x'), n: fc.nat(6) }) }
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 25 }), async (steps) => {
        if (mode === 'with') startRelay();
        const me = newAccount();
        const devices = [new Device(me), new Device(me), new Device(me)];
        for (const id of ids) devices[0].add(makeBook(id));
        await devices[0].turnOn();
        for (const d of devices.slice(1)) {
          await d.turnOn();
          for (const id of ids) await d.sync.download(id);
        }
        const furthest: Record<string, number> = { x: 0, y: 0 };
        const lastTitle: Record<string, string> = { x: 'Title of x', y: 'Title of y' };
        const lastPage: Record<string, number | null> = { x: null, y: null };
        for (const [i, s] of steps.entries()) {
          const d = devices[s.d];
          if (s.do === 'read') {
            // Never the same page twice, nor one so near that it looks like settling.
            const page = ((s.n % 9) * 25 + i) * 3 + 10;
            d.read(s.id, page);
            lastPage[s.id] = page;
            furthest[s.id] = Math.max(furthest[s.id], page);
          } else if (s.do === 'rename') {
            lastTitle[s.id] = `Named ${s.n} at ${clock}`;
            d.rename(s.id, lastTitle[s.id]);
          } else if (s.do === 'reimport') {
            d.add(makeBook(s.id));
          } else {
            let calls = 0;
            d.fault = () =>
              s.do !== 'sync' && calls++ === s.n % 3
                ? s.do === 'sync-lossy'
                  ? 'lose-reply'
                  : 'drop'
                : null;
            await d.sync.sync();
            d.fault = () => null;
          }
        }
        for (let i = 0; i < 2; i++) for (const d of devices) await d.sync.sync();
        for (const id of ids) {
          const [first, ...rest] = devices.map((d) => d.book(id));
          for (const other of rest) {
            expect(other, JSON.stringify([id, first, ...rest])).toEqual(first);
          }
          expect(first).toMatchObject({ title: lastTitle[id], far: furthest[id], page: lastPage[id] });
        }
        for (const d of devices) {
          d.sync.stop();
          d.db.close();
        }
      }),
      { numRuns: Number(process.env.LIBRARY_SYNC_RUNS ?? 15) }
    );
  }, 90_000);
});
