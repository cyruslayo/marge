/**
 * The library sync engine: decides what to send and fetch, and in which order.
 *
 * It holds no truth of its own. What belongs to whom, what is unsent and every merge live in
 * the device's database (librarySyncStorage.ts), so stopping at any point is safe: the next run
 * looks again and carries on.
 */
import {
  LIBRARY_MAX_BOOK_BYTES,
  LIBRARY_MAX_RECORD_BYTES,
  LIBRARY_PLACES_MAX,
  LIBRARY_PUSH_MAX_BYTES,
  LIBRARY_PUSH_MAX_RECORDS,
  type LibraryPushRecord,
} from '../core/librarySync/protocol';
import { packagePart } from '../core/librarySync/bookPackage';
import type { CoverRecord } from '../core/librarySync/records';
import { LibraryApiError, type LibraryApi } from './libraryApi';
import type {
  LibraryAccount,
  LibraryInput,
  LibraryOperation,
  LibraryOutput,
  LibraryShelf,
  NewBook,
} from './librarySyncStorage';

export interface LibraryStorage {
  library<K extends LibraryOperation>(op: K, input: LibraryInput<K>): Promise<LibraryOutput<K>>;
}

export interface LibraryMedia {
  packBook(input: { cts_hash: string; opfs_cts_path: string }): Promise<{
    bytes: Uint8Array;
    parts: string[];
  }>;
  /** A small picture of a cover. Null when the file is missing or cannot be made smaller here. */
  makeCover(input: {
    cts_hash: string;
    opfs_cts_path: string;
    asset_id: string;
  }): Promise<CoverRecord | null>;
  /** Stores a cover chosen on another device, unless this device has the original. */
  saveCover(input: { cts_hash: string; cover: CoverRecord }): Promise<void>;
  downloadedParts(input: { package_id: string; parts: string[] }): Promise<number[]>;
  savePart(input: {
    package_id: string;
    index: number;
    sha256: string;
    bytes: Uint8Array;
  }): Promise<void>;
  unpackBook(input: {
    package_id: string;
    cts_hash: string;
    bytes: number;
    parts: string[];
  }): Promise<{ opfs_cts_path: string; total_blocks: number; shingle_signature: number[] }>;
  forgetParts(packageId?: string): Promise<void>;
}

export type LibraryPhase =
  /** Not signed in, switched off, or not asked yet. */
  | 'off'
  | 'syncing'
  | 'synced'
  | 'offline'
  | 'signin'
  /** The synced copy was deleted from another device. */
  | 'deleted'
  | 'full'
  /** Marge itself has no room for more books. */
  | 'no-room'
  | 'unavailable'
  | 'error';

export interface LibrarySyncState {
  phase: LibraryPhase;
  account: LibraryAccount | null;
  shelf: LibraryShelf | null;
  /** 0 to 1 for each book downloading now. */
  downloads: Record<string, number>;
  failed: Record<string, string>;
  uploading: { cts_hash: string; progress: number } | null;
}

export interface LibraryQuestion {
  /** True when the account already has a library, from another device. */
  existing: boolean;
  /** Books on this device the reader would be adding. */
  books: NewBook[];
  /** Books that may turn out to be a circle host's. They follow the reader's answer too. */
  unsettled: string[];
}

export interface LibrarySyncDeps {
  userId: string;
  storage: LibraryStorage;
  media: LibraryMedia;
  api: LibraryApi;
  /**
   * Whether a book was received from a circle host. Null when that cannot be told right now;
   * the book then waits instead of being uploaded.
   */
  isFromCircleHost(ctsHash: string): Promise<boolean | null>;
  /** The shelf changed underneath the app. */
  onLibraryChanged(): void;
  onElsewhere(places: Array<{ cts_hash: string; block_index: number }>): void;
  /** A downloaded book is in place; its text can be indexed for search. */
  onInstalled(ctsHash: string, opfsPath: string): void;
  onState(state: LibrarySyncState): void;
  /** Runs `work` only if no other tab is at it. */
  exclusive?<T>(work: () => Promise<T>): Promise<T | null>;
  now?(): number;
}

/** Reading everything again now and then repairs whatever a lost backup or a bug left behind. */
const FULL_CHECK_MS = 24 * 60 * 60_000;
/** With nothing to send, how often to look for changes from other devices. */
const IDLE_PULL_MS = 15 * 60_000;
/** A full library stays full until something is removed, so there is no point in asking often. */
const FULL_RETRY_MS = 60 * 60_000;
const MAX_PUSH_ROUNDS = 6;
/** While pages turn, pass the place on this often at most. Leaving never waits. */
const PLACE_EVERY_MS = 20_000;
/** A download must not hang on the place; it arrives with the next exchange. */
const PLACE_WAIT_MS = 3_000;

const PROBLEM_TOO_LARGE = 'This book is too large to sync.';
const PROBLEM_FILE = 'This book’s file could not be read.';

/** This run must not go on: the page moved on, or the reader turned sync off. */
class Stopped extends Error {}

export function createLibrarySync(deps: LibrarySyncDeps) {
  const { userId: user_id, storage, media, api } = deps;
  const now = deps.now ?? Date.now;
  const exclusive = deps.exclusive ?? ((work) => work());

  let state: LibrarySyncState = {
    phase: 'off',
    account: null,
    shelf: null,
    downloads: {},
    failed: {},
    uploading: null,
  };
  let stopped = false;
  let running: Promise<void> | null = null;
  let again = false;
  let retryAt = 0;
  let turningOff = false;
  const coversTried = new Set<string>();
  const unsendable = new Set<string>();
  let full: { phase: 'full' | 'no-room'; until: number } | null = null;
  const downloads = new Map<string, Promise<boolean>>();
  let placesSince = 0;
  let placesAt = 0;

  function publish(patch: Partial<LibrarySyncState>): void {
    if (stopped) return;
    state = { ...state, ...patch };
    deps.onState(state);
  }

  /**
   * Asked before anything is sent or stored. The answer comes from the database, so turning sync
   * off in another tab stops this one as well.
   */
  async function isOn(library: string): Promise<boolean> {
    if (stopped || turningOff) return false;
    const account = await storage.library('account', { user_id });
    return !stopped && !turningOff && account?.enabled === true && account.library_id === library;
  }

  async function check(library: string): Promise<void> {
    if (!(await isOn(library))) throw new Stopped();
  }

  async function refreshShelf(): Promise<void> {
    const account = await storage.library('account', { user_id });
    const shelf = account?.enabled ? await storage.library('shelf', { user_id }) : null;
    publish({ account, shelf });
  }

  function phaseFor(err: unknown): LibraryPhase {
    if (!(err instanceof LibraryApiError)) {
      // fetch reports every network failure as a TypeError.
      return err instanceof TypeError ? 'offline' : 'error';
    }
    if (err.status === 401) return 'signin';
    if (err.code === 'LIBRARY_GONE' || err.code === 'LIBRARY_CHANGED') return 'deleted';
    if (err.code === 'LIBRARY_FULL') return 'full';
    if (err.code === 'STORAGE_FULL') return 'no-room';
    if (err.status === 503) {
      if (err.retryAfter) retryAt = now() + err.retryAfter * 1000;
      return 'unavailable';
    }
    if (err.status === 429) {
      retryAt = now() + (err.retryAfter ?? 60) * 1000;
      return 'offline';
    }
    return err.status >= 500 ? 'offline' : 'error';
  }

  async function confirmDeleted(library: string): Promise<LibraryPhase> {
    try {
      const status = await api.status();
      if (status.user_id !== user_id) return 'signin';
      return status.library_id === library ? 'error' : 'deleted';
    } catch (err) {
      const phase = phaseFor(err);
      return phase === 'deleted' ? 'error' : phase;
    }
  }

  async function takeIn(input: Omit<LibraryInput<'receive'>, 'user_id'>): Promise<void> {
    const result = await storage.library('receive', { user_id, ...input });
    for (const item of result.covers) {
      await media
        .saveCover(item)
        .catch((err) => console.warn('Could not save a synced cover:', err));
    }
    if (result.changed) deps.onLibraryChanged();
    if (result.elsewhere.length > 0) deps.onElsewhere(result.elsewhere);
  }

  /**
   * Swaps places with the reader's other devices, without starting the server. It does not wait
   * for a sync in progress: leaving a book during a long upload must still pass the place on.
   * False when it could not, and then the place has to go the long way.
   */
  async function exchangePlaces(onlyIfUnsent = false): Promise<boolean> {
    if (stopped) return false;
    try {
      const account = await storage.library('account', { user_id });
      const library = account?.enabled ? account.library_id : null;
      if (!library) return false;
      const { places } = await storage.library('unsentPlaces', {
        user_id,
        limit: LIBRARY_PLACES_MAX,
      });
      if (onlyIfUnsent && places.length === 0) return true;
      if (places.length > 0) placesAt = now();
      const answer = await api.places(library, placesSince, places);
      if (!(await isOn(library))) return false;
      const result = await storage.library('takePlaces', {
        user_id,
        sent: places,
        places: answer.places,
      });
      placesSince = Math.max(placesSince, answer.version);
      if (result.changed) {
        await refreshShelf();
        deps.onLibraryChanged();
      }
      if (result.elsewhere.length > 0) deps.onElsewhere(result.elsewhere);
      return true;
    } catch (err) {
      // Offline, or this server has no relay, or it does not know this session yet.
      if (!(err instanceof TypeError || err instanceof LibraryApiError)) {
        console.warn('Could not pass the reading place on:', err);
      }
      return false;
    }
  }

  async function pull(library: string, account: LibraryAccount): Promise<void> {
    let full = now() - account.last_full_at >= FULL_CHECK_MS;
    let since = full ? 0 : account.cursor;
    const records: string[] = [];
    const packages: string[] = [];
    for (;;) {
      await check(library);
      const page = await api.changes(library, since);
      await check(library);
      if (!full && since > page.latest_seq) {
        // The server is behind this device: it was restored from a backup. Compare everything.
        full = true;
        since = 0;
        continue;
      }
      records.push(...page.records.map((r) => `${r.kind}:${r.id}`));
      packages.push(...page.packages.map((p) => p.id));
      await takeIn({ records: page.records, packages: page.packages, cursor: page.cursor });
      since = page.cursor;
      if (!page.more) break;
    }
    if (full) await storage.library('finishFull', { user_id, records, packages, now: now() });
  }

  /** Decides about books that appeared since the last run. */
  async function claimNewBooks(library: string): Promise<void> {
    const books: LibraryInput<'claim'>['books'] = [];
    for (const book of await storage.library('newBooks', { user_id })) {
      const fromCircle = await deps.isFromCircleHost(book.cts_hash);
      if (fromCircle === null) continue;
      books.push({
        cts_hash: book.cts_hash,
        skip: fromCircle ? 'circle' : book.other_account ? 'account' : null,
      });
    }
    await check(library);
    if (books.length > 0) await storage.library('claim', { user_id, books });
  }

  async function pushRecords(library: string, records: LibraryPushRecord[]): Promise<void> {
    let batch: LibraryPushRecord[] = [];
    let size = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      const sent = batch;
      batch = [];
      size = 0;
      await check(library);
      const results = await api.push(library, sent);
      await check(library);
      const accepted = results.flatMap((result, i) =>
        result.ok
          ? [{ kind: result.kind, id: result.id, seq: result.seq, data: sent[i].data }]
          : []
      );
      if (accepted.length > 0) {
        await storage.library('acknowledge', { user_id, records: accepted });
      }
      const behind = results.flatMap((r) => (!r.ok && r.current ? [r.current] : []));
      if (behind.length > 0) await takeIn({ records: behind, packages: [] });
    };
    for (const record of records) {
      const bytes = JSON.stringify(record).length * 3;
      if (
        batch.length >= LIBRARY_PUSH_MAX_RECORDS ||
        size + bytes > LIBRARY_PUSH_MAX_BYTES - 1000
      ) {
        await flush();
      }
      batch.push(record);
      size += bytes;
    }
    await flush();
  }

  async function pushChanges(library: string): Promise<void> {
    // A refused record is merged and offered again. Other devices writing at the same moment can
    // refuse it more than once, so this has a limit; the next run picks up what is left.
    for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
      const { records } = await storage.library('pending', { user_id });
      if (records.length === 0) return;
      await pushRecords(library, records);
    }
  }

  async function pushCovers(library: string): Promise<void> {
    const { covers } = await storage.library('pending', { user_id });
    for (const item of covers) {
      const key = `${item.cts_hash}/${item.cover_asset_id}`;
      if (coversTried.has(key)) continue;
      coversTried.add(key);
      const cover = await media
        .makeCover({
          cts_hash: item.cts_hash,
          opfs_cts_path: item.opfs_cts_path,
          asset_id: item.cover_asset_id,
        })
        .catch(() => null);
      if (!cover || cover.data_b64.length > LIBRARY_MAX_RECORD_BYTES * 0.8) continue;
      await pushRecords(library, [
        { kind: 'cover', id: item.cts_hash, base_seq: item.base_seq, data: cover },
      ]);
    }
  }

  async function uploadBook(
    library: string,
    item: { cts_hash: string; opfs_cts_path: string }
  ): Promise<void> {
    const { cts_hash } = item;
    const setProblem = (problem: string) => {
      unsendable.add(cts_hash);
      return storage.library('setProblem', { user_id, cts_hash, problem });
    };

    let pack: { bytes: Uint8Array; parts: string[] };
    try {
      pack = await media.packBook(item);
    } catch (err) {
      console.warn('Could not prepare a book for syncing:', err);
      await setProblem(PROBLEM_FILE);
      return;
    }
    await check(library);
    const size = pack.bytes.byteLength;
    if (size > LIBRARY_MAX_BOOK_BYTES) {
      await setProblem(PROBLEM_TOO_LARGE);
      return;
    }
    let started;
    try {
      started = await api.startUpload(library, { id: cts_hash, bytes: size, parts: pack.parts });
    } catch (err) {
      // Another device has the same book on its way.
      if (err instanceof LibraryApiError && err.code === 'UPLOAD_BUSY') return;
      const phase = phaseFor(err);
      if (phase === 'full' || phase === 'no-room') full = { phase, until: now() + FULL_RETRY_MS };
      throw err;
    }
    if (!started.ready) {
      const received = new Set(started.received);
      for (let i = 0; i < pack.parts.length; i++) {
        publish({ uploading: { cts_hash, progress: i / pack.parts.length } });
        if (received.has(i)) continue;
        await check(library);
        await api.putPart(library, started.package_id, i, packagePart(pack.bytes, i));
      }
      await check(library);
      await api.finishUpload(library, started.package_id);
    }
    await check(library);
    await storage.library('packageReady', {
      user_id,
      cts_hash,
      package_id: started.package_id,
      bytes: size,
    });
  }

  async function uploadBooks(library: string): Promise<void> {
    const { uploads } = await storage.library('pending', { user_id });
    if (full && now() < full.until) return;
    full = null;
    try {
      for (const item of uploads) {
        // A book that cannot be sent is tried once a visit, not on every sync.
        if (unsendable.has(item.cts_hash)) continue;
        await uploadBook(library, item);
        await refreshShelf();
        // A long queue of books must not hold up the reader's place.
        await pushChanges(library);
      }
    } finally {
      publish({ uploading: null });
    }
  }

  async function runOnce(): Promise<void> {
    const account = await storage.library('account', { user_id });
    if (!account?.enabled || !account.library_id) {
      // The reason stays on screen until sync is turned on again.
      publish({ phase: state.phase === 'deleted' ? 'deleted' : 'off', account, shelf: null });
      return;
    }
    if (now() < retryAt) return;
    const library = account.library_id;
    publish({ phase: 'syncing', account });
    try {
      await pull(library, account);
      await claimNewBooks(library);
      await pushChanges(library);
      await pushCovers(library);
      await storage.library('synced', { user_id, now: now() });
      // The server has just vouched for this session, so the relay takes places from here on.
      await exchangePlaces();
      await refreshShelf();
      await uploadBooks(library);
      await refreshShelf();
      const waiting = full && (state.shelf?.uploads_waiting ?? 0) > 0;
      publish({ phase: waiting && full ? full.phase : 'synced' });
    } catch (err) {
      if (stopped) return;
      if (err instanceof Stopped || !(await isOn(library))) {
        // turnOff reports for itself; this is for a tab that was not the one asked.
        if (!turningOff) {
          await refreshShelf();
          publish({ phase: 'off' });
        }
        return;
      }
      let phase = phaseFor(err);
      // Another tab may have signed in to another account. That says nothing about this library.
      if (phase === 'deleted') phase = await confirmDeleted(library);
      if (phase === 'error') console.warn('Library sync failed:', err);
      if (phase === 'deleted') {
        // The reader deleted it elsewhere. Sending everything again would undo that.
        await storage.library('disable', { user_id });
        await media.forgetParts().catch(() => {});
      }
      await refreshShelf().catch(() => {});
      publish({ phase });
    }
  }

  /** Syncs now, or right after the run in progress. */
  function sync(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          // Another tab is at it: show what it has done so far.
          if ((await exclusive(runOnce)) === null) await refreshShelf();
        } while (again && !stopped);
      } catch (err) {
        console.warn('Library sync stopped:', err);
        publish({ phase: 'error' });
      } finally {
        running = null;
      }
    })();
    return running;
  }

  async function downloadBook(cts_hash: string): Promise<boolean> {
    const setProgress = (progress: number | null) => {
      const next = { ...state.downloads };
      if (progress === null) delete next[cts_hash];
      else next[cts_hash] = progress;
      publish({ downloads: next });
    };
    const { [cts_hash]: _old, ...failed } = state.failed;
    publish({ failed });
    setProgress(0);
    try {
      const account = await storage.library('account', { user_id });
      const shelf = await storage.library('shelf', { user_id });
      const book = shelf.cloud.find((b) => b.cts_hash === cts_hash);
      if (!account?.library_id || !book) return false;
      if (!book.package_id) throw new Error('Your other device has not finished uploading this book yet.');
      const library = account.library_id;
      const manifest = await api.manifest(library, book.package_id);
      const have = new Set(await media.downloadedParts(manifest));
      let done = have.size;
      for (const [index, sha256] of manifest.parts.entries()) {
        setProgress(done / manifest.parts.length);
        if (have.has(index)) continue;
        await check(library);
        const bytes = await api.getPart(library, manifest.package_id, index);
        await check(library);
        await media.savePart({ package_id: manifest.package_id, index, sha256, bytes });
        done += 1;
      }
      setProgress(1);
      const unpacked = await media.unpackBook({
        package_id: manifest.package_id,
        cts_hash,
        bytes: manifest.bytes,
        parts: manifest.parts,
      });
      // The reader may have read on elsewhere since the shelf was last refreshed.
      await Promise.race([
        exchangePlaces(),
        new Promise((resolve) => setTimeout(resolve, PLACE_WAIT_MS)),
      ]);
      await check(library);
      const { ok } = await storage.library('install', { user_id, cts_hash, ...unpacked });
      await media.forgetParts(manifest.package_id).catch(() => {});
      if (!ok) return false;
      if (book.cover) await media.saveCover({ cts_hash, cover: book.cover }).catch(() => {});
      await refreshShelf();
      deps.onInstalled(cts_hash, unpacked.opfs_cts_path);
      deps.onLibraryChanged();
      return true;
    } catch (err) {
      if (err instanceof Stopped) return false;
      console.warn('Downloading a book stopped:', err);
      const message =
        err instanceof TypeError || (err instanceof LibraryApiError && err.status >= 429)
          ? 'The download stopped. Tap to carry on.'
          : err instanceof Error && !(err instanceof LibraryApiError)
            ? err.message
            : 'This book could not be downloaded. Tap to try again.';
      publish({ failed: { ...state.failed, [cts_hash]: message } });
      return false;
    } finally {
      setProgress(null);
    }
  }

  /** Splits the books on this device by what the reader may add. */
  async function booksToOffer(): Promise<Pick<LibraryQuestion, 'books' | 'unsettled'>> {
    const books: NewBook[] = [];
    const unsettled: string[] = [];
    for (const book of await storage.library('newBooks', { user_id })) {
      const fromCircle = await deps.isFromCircleHost(book.cts_hash);
      if (fromCircle === null) unsettled.push(book.cts_hash);
      else if (!fromCircle) books.push(book);
    }
    return { books, unsettled };
  }

  return {
    sync,

    /**
     * Passes the reading place on, then syncs only when something else is waiting to go out, or
     * when the reader comes back after a while: each sync wakes the server. Where there is no
     * relay, the place itself wakes it, but only when the reader leaves.
     */
    async tick(moment: 'reading' | 'leaving' | 'back' = 'reading'): Promise<void> {
      if (stopped) return;
      const soon = moment === 'reading' && now() - placesAt < PLACE_EVERY_MS;
      const passedOn = soon || (await exchangePlaces(moment !== 'back'));
      if (stopped || running) return;
      const account = await storage.library('account', { user_id });
      if (!account?.enabled) return;
      if (moment !== 'back' || now() - (account.last_synced_at ?? 0) < IDLE_PULL_MS) {
        const pending = await storage.library('pending', { user_id });
        const fresh = await storage.library('newBooks', { user_id });
        const uploads =
          full && now() < full.until
            ? []
            : pending.uploads.filter((book) => !unsendable.has(book.cts_hash));
        const records = pending.records.filter(
          (record) => (moment !== 'reading' && !passedOn) || record.kind !== 'place'
        );
        if (records.length + uploads.length + fresh.length === 0) return;
      }
      await sync();
    },

    exchangePlaces,
    state: () => state,
    stop(): void {
      stopped = true;
    },

    /** Loads what this device knows, without the network. */
    async open(): Promise<void> {
      await refreshShelf();
    },

    /** What to ask the reader, or null when there is nothing to ask. */
    async question(): Promise<LibraryQuestion | null> {
      const account = await storage.library('account', { user_id });
      if (account?.enabled || account?.asked) return null;
      const { library_id } = await api.status();
      return { existing: library_id !== null, ...(await booksToOffer()) };
    },

    /** For someone turning it on from settings after saying "Not now". */
    async describe(): Promise<LibraryQuestion> {
      const { library_id } = await api.status();
      return { existing: library_id !== null, ...(await booksToOffer()) };
    },

    /** 'add' puts this device's books in the library; 'keep' leaves them on this device only. */
    async turnOn(question: LibraryQuestion, choice: 'add' | 'keep'): Promise<void> {
      const { library_id } = await api.enable(user_id);
      placesSince = 0;
      if (stopped) throw new Stopped();
      // Another account's books are only added when the reader was asked about them by number.
      const add = question.books
        .filter((b) => choice === 'add' && (question.existing || !b.other_account))
        .map((b) => b.cts_hash);
      const skip = question.books.map((b) => b.cts_hash).filter((id) => !add.includes(id));
      if (choice === 'keep') skip.push(...question.unsettled);
      await storage.library('enable', {
        user_id,
        library_id,
        add,
        skip,
      });
      await refreshShelf();
      void sync();
    },

    async decline(): Promise<void> {
      await storage.library('decline', { user_id });
      await refreshShelf();
    },

    /** Books on this device stay either way. */
    async turnOff(deleteCopy: boolean): Promise<void> {
      // Set first, so an upload in progress stops before its next request.
      turningOff = true;
      try {
        const account = await storage.library('account', { user_id });
        if (deleteCopy && account?.library_id) await api.deleteLibrary(account.library_id);
        await storage.library('disable', { user_id });
        await running;
        await media.forgetParts().catch(() => {});
        await refreshShelf();
        publish({ phase: 'off', failed: {}, uploading: null });
      } finally {
        turningOff = false;
      }
    },

    /** Resolves true once the book is on the shelf. A second call joins the first. */
    download(ctsHash: string): Promise<boolean> {
      const active = downloads.get(ctsHash);
      if (active) return active;
      const job = downloadBook(ctsHash).finally(() => downloads.delete(ctsHash));
      downloads.set(ctsHash, job);
      return job;
    },

    async putBack(ctsHash: string): Promise<void> {
      await storage.library('putBack', { user_id, cts_hash: ctsHash });
      await refreshShelf();
    },

    async addBook(ctsHash: string): Promise<void> {
      await storage.library('claim', { user_id, books: [{ cts_hash: ctsHash, skip: null }] });
      await refreshShelf();
      void sync();
    },
  };
}

export type LibrarySync = ReturnType<typeof createLibrarySync>;
