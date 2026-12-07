/**
 * Opens, releases and reopens the SQLite database. Kept apart from the worker's
 * message handling so that the lock cases can be tested.
 */
import type { Database, SAHPoolUtil, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { StorageReason, StorageStatus } from './rpcTypes';
import { SCHEMA_MIGRATION_SQL } from './storageSchema';

/** Waits between attempts while another worker still holds the files. */
export const LOCK_RETRY_DELAYS_MS = [100, 200, 300, 400];

const POOL_OPTIONS = {
  directory: '/marge-db',
  initialCapacity: 6,
  // Without this the library DELETES the stored database when opening it fails.
  preserveOnInitFailure: true,
  // Without this the library replays the first failure instead of trying again.
  forceReinitIfPreviouslyFailed: true,
};

export function isLockError(err: unknown): boolean {
  const { name, message } = (err ?? {}) as Partial<Error>;
  return (
    name === 'NoModificationAllowedError' ||
    /createSyncAccessHandle|Access Handles cannot be created/i.test(message ?? '')
  );
}

function reasonFor(err: unknown): StorageReason {
  if (isLockError(err)) return 'locked_by_another_tab';
  const { name, message } = (err ?? {}) as Partial<Error>;
  if (name === 'SecurityError' || /Missing required OPFS APIs/i.test(message ?? '')) {
    return 'opfs_unavailable';
  }
  return 'init_error';
}

interface StorageSessionOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Run once, on the first opening of the saved library; never on a temporary one. */
  onFirstSavedOpen?: (db: Database) => Promise<void>;
}

export function createStorageSession(
  loadSqlite: () => Promise<Sqlite3Static>,
  {
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onFirstSavedOpen,
  }: StorageSessionOptions = {}
) {
  let sqlitePromise: Promise<Sqlite3Static> | null = null;
  let pool: SAHPoolUtil | null = null;
  let db: Database | null = null;
  let status: StorageStatus = { storageMode: 'memory' };
  let initPromise: Promise<StorageStatus> | null = null;
  let releasing: Promise<void> | null = null;
  // Set when the saved library was released and no caller has been told otherwise since.
  let expectOpfs = false;
  // Reopening is not a fresh start: a page restored by Back may still be offering Undo.
  let firstSavedOpenDone = false;

  function loadModule(): Promise<Sqlite3Static> {
    sqlitePromise ??= loadSqlite().catch((err) => {
      sqlitePromise = null;
      throw err;
    });
    return sqlitePromise;
  }

  /** Never removes or clears the pool: a lock only means "try again later". */
  async function acquirePool(sqlite3: Sqlite3Static): Promise<SAHPoolUtil> {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!pool) pool = await sqlite3.installOpfsSAHPoolVfs(POOL_OPTIONS);
        else if (pool.isPaused()) await pool.unpauseVfs();
        return pool;
      } catch (err) {
        if (!isLockError(err) || attempt >= LOCK_RETRY_DELAYS_MS.length) throw err;
        await sleep(LOCK_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  async function openSaved(sqlite3: Sqlite3Static): Promise<Database> {
    const active = await acquirePool(sqlite3);
    let opened: Database | null = null;
    try {
      opened = new active.OpfsSAHPoolDb('/marge.sqlite3');
      opened.exec(SCHEMA_MIGRATION_SQL);
      return opened;
    } catch (err) {
      opened?.close();
      active.pauseVfs();
      throw err;
    }
  }

  async function runFirstSavedOpen(saved: Database): Promise<void> {
    if (firstSavedOpenDone) return;
    firstSavedOpenDone = true;
    try {
      await onFirstSavedOpen?.(saved);
    } catch (err) {
      console.warn('Startup cleanup failed:', err);
    }
  }

  async function open(): Promise<StorageStatus> {
    const sqlite3 = await loadModule();
    try {
      const saved = await openSaved(sqlite3);
      // Before `db` is set, so no other call reads while the cleanup runs.
      await runFirstSavedOpen(saved);
      db = saved;
      status = { storageMode: 'opfs' };
    } catch (err) {
      console.warn('Saved storage is unavailable, using a temporary database:', err);
      db = new sqlite3.oo1.DB(':memory:', 'c');
      db.exec(SCHEMA_MIGRATION_SQL);
      status = { storageMode: 'memory', storageReason: reasonFor(err) };
    }
    return status;
  }

  /** Every concurrent caller shares one opening. */
  function start(): Promise<StorageStatus> {
    if (releasing) return releasing.then(start);
    if (db) return Promise.resolve(status);
    initPromise ??= open().catch((err) => {
      initPromise = null;
      throw err;
    });
    return initPromise;
  }

  return {
    init(): Promise<StorageStatus> {
      expectOpfs = false;
      return start();
    },

    status: start,

    async retry(): Promise<StorageStatus> {
      expectOpfs = false;
      if (releasing) await releasing;
      if (db && status.storageMode === 'memory') {
        db.close();
        db = null;
        initPromise = null;
      }
      return start();
    },

    async database(): Promise<Database> {
      await start();
      // A write meant for the saved library must not land in a temporary one.
      if (expectOpfs && status.storageMode === 'memory') {
        throw new Error('Storage is in use by another tab, so this change was not saved.');
      }
      if (!db) throw new Error('SQLite database failed to initialize');
      return db;
    },

    release(): Promise<void> {
      releasing ??= (async () => {
        if (initPromise && !db) {
          await initPromise.catch(() => {});
          // Let the calls that were waiting for the database run first.
          await sleep(0);
        }
        if (db && status.storageMode === 'opfs') expectOpfs = true;
        db?.close();
        db = null;
        initPromise = null;
        pool?.pauseVfs();
      })().finally(() => {
        releasing = null;
      });
      return releasing;
    },
  };
}
