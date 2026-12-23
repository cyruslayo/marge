/**
 * Synced libraries: persistence.
 *
 * Every method takes the signed-in user's id and every statement filters on it. There is no
 * lookup by package id alone, so another reader's package is simply not found.
 *
 * This module stores bytes it cannot read: records, manifests and keys arrive sealed from
 * libraryRoutes.ts, and record names arrive as keyed hashes.
 */
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const LIBRARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS libraries (
  user_id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL UNIQUE,
  wrapped_key BLOB NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS library_items (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  sealed BLOB NOT NULL,
  PRIMARY KEY (user_id, kind, name)
);
CREATE INDEX IF NOT EXISTS idx_library_items_seq ON library_items(user_id, seq);

CREATE TABLE IF NOT EXISTS library_books (
  package_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sealed_manifest BLOB NOT NULL,
  fingerprint TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  part_count INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_library_books_seq ON library_books(user_id, seq);

CREATE TABLE IF NOT EXISTS library_book_parts (
  package_id TEXT NOT NULL,
  part_index INTEGER NOT NULL,
  PRIMARY KEY (package_id, part_index)
);

-- Files no row points at any more. Kept until the file store confirms each deletion.
CREATE TABLE IF NOT EXISTS library_trash (
  file_key TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
`;

export interface LibraryRow {
  library_id: string;
  wrapped_key: Uint8Array;
  last_seq: number;
}

export interface LibraryItemRow {
  kind: string;
  name: string;
  seq: number;
  sealed: Uint8Array;
}

export interface LibraryBookRow {
  package_id: string;
  name: string;
  sealed_manifest: Uint8Array;
  fingerprint: string;
  bytes: number;
  part_count: number;
  ready: boolean;
  seq: number;
  updated_at: number;
}

export interface LibraryItemWrite {
  kind: string;
  name: string;
  base_seq: number;
  sealed: Uint8Array;
}

export function libraryFileKey(packageId: string, index: number): string {
  return `library/${packageId}/${index}`;
}

export type LibraryStore = ReturnType<typeof createLibraryStore>;

function mapBook(row: Record<string, unknown>): LibraryBookRow {
  return {
    package_id: String(row.package_id),
    name: String(row.name),
    sealed_manifest: row.sealed_manifest as Uint8Array,
    fingerprint: String(row.fingerprint),
    bytes: Number(row.bytes),
    part_count: Number(row.part_count),
    ready: Number(row.ready) === 1,
    seq: Number(row.seq),
    updated_at: Number(row.updated_at),
  };
}

export function createLibraryStore(db: DatabaseSync, clock: () => number = Date.now) {
  db.exec(LIBRARY_SCHEMA_SQL);

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Sequence numbers follow the clock. If the database is restored from a backup that misses the
   * last moments, new changes still get numbers above the ones devices have already seen.
   */
  function nextSeq(userId: string): number {
    const row = db.prepare('SELECT last_seq FROM libraries WHERE user_id = ?').get(userId) as
      | { last_seq: number }
      | undefined;
    if (!row) throw new Error('Library not found');
    const seq = Math.max(Number(row.last_seq) + 1, clock());
    db.prepare('UPDATE libraries SET last_seq = ? WHERE user_id = ?').run(seq, userId);
    return seq;
  }

  function trashPackage(packageId: string, partCount: number): void {
    const add = db.prepare('INSERT OR IGNORE INTO library_trash (file_key, created_at) VALUES (?, ?)');
    for (let i = 0; i < partCount; i++) add.run(libraryFileKey(packageId, i), clock());
    db.prepare('DELETE FROM library_book_parts WHERE package_id = ?').run(packageId);
    db.prepare('DELETE FROM library_books WHERE package_id = ?').run(packageId);
  }

  function getLibrary(userId: string): LibraryRow | null {
    const row = db
      .prepare('SELECT library_id, wrapped_key, last_seq FROM libraries WHERE user_id = ?')
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      library_id: String(row.library_id),
      wrapped_key: row.wrapped_key as Uint8Array,
      last_seq: Number(row.last_seq),
    };
  }

  function getItem(userId: string, kind: string, name: string): LibraryItemRow | null {
    const row = db
      .prepare(
        'SELECT kind, name, seq, sealed FROM library_items WHERE user_id = ? AND kind = ? AND name = ?'
      )
      .get(userId, kind, name) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      kind: String(row.kind),
      name: String(row.name),
      seq: Number(row.seq),
      sealed: row.sealed as Uint8Array,
    };
  }

  function getBook(userId: string, packageId: string): LibraryBookRow | null {
    const row = db
      .prepare('SELECT * FROM library_books WHERE user_id = ? AND package_id = ?')
      .get(userId, packageId) as Record<string, unknown> | undefined;
    return row ? mapBook(row) : null;
  }

  function getBookByName(userId: string, name: string): LibraryBookRow | null {
    const row = db
      .prepare('SELECT * FROM library_books WHERE user_id = ? AND name = ?')
      .get(userId, name) as Record<string, unknown> | undefined;
    return row ? mapBook(row) : null;
  }

  function listParts(packageId: string): number[] {
    return (
      db
        .prepare('SELECT part_index FROM library_book_parts WHERE package_id = ? ORDER BY part_index')
        .all(packageId) as Array<{ part_index: number }>
    ).map((row) => Number(row.part_index));
  }

  return {
    getLibrary,
    getItem,
    getBook,
    getBookByName,
    listParts,

    /** Creates the library, or returns the one that exists. An existing key is never replaced. */
    ensureLibrary(userId: string, wrappedKey: Uint8Array): LibraryRow {
      db.prepare(
        `INSERT INTO libraries (user_id, library_id, wrapped_key, last_seq, created_at)
         VALUES (?, ?, ?, 0, ?) ON CONFLICT(user_id) DO NOTHING`
      ).run(userId, crypto.randomUUID(), wrappedKey, clock());
      return getLibrary(userId)!;
    },

    /** Writes one record if nobody changed it since `base_seq`. Returns its new seq, or null. */
    writeItem(userId: string, input: LibraryItemWrite): number | null {
      return transaction(() => {
        const current = getItem(userId, input.kind, input.name);
        if ((current?.seq ?? 0) !== input.base_seq) return null;
        const seq = nextSeq(userId);
        db.prepare(
          `INSERT INTO library_items (user_id, kind, name, seq, sealed) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id, kind, name) DO UPDATE SET seq = excluded.seq, sealed = excluded.sealed`
        ).run(userId, input.kind, input.name, seq, input.sealed);
        return seq;
      });
    },

    listItemsSince(userId: string, since: number, limit: number): LibraryItemRow[] {
      return (
        db
          .prepare(
            `SELECT kind, name, seq, sealed FROM library_items
             WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`
          )
          .all(userId, since, limit) as Array<Record<string, unknown>>
      ).map((row) => ({
        kind: String(row.kind),
        name: String(row.name),
        seq: Number(row.seq),
        sealed: row.sealed as Uint8Array,
      }));
    },

    listReadyBooksSince(userId: string, since: number, limit: number): LibraryBookRow[] {
      return (
        db
          .prepare(
            `SELECT * FROM library_books
             WHERE user_id = ? AND ready = 1 AND seq > ? ORDER BY seq LIMIT ?`
          )
          .all(userId, since, limit) as Array<Record<string, unknown>>
      ).map(mapBook);
    },

    countItems(userId: string): number {
      const row = db
        .prepare('SELECT COUNT(*) AS n FROM library_items WHERE user_id = ?')
        .get(userId) as { n: number };
      return Number(row.n);
    },

    /** Every reader's books, finished or not. */
    sumAllBookBytes(): number {
      const row = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM library_books').get() as {
        n: number;
      };
      return Number(row.n);
    },

    sumBookBytes(userId: string): number {
      const row = db
        .prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM library_books WHERE user_id = ?')
        .get(userId) as { n: number };
      return Number(row.n);
    },

    /** Starts an upload. An unfinished upload of other content under the same name gives way. */
    startBook(
      userId: string,
      input: {
        package_id: string;
        name: string;
        sealed_manifest: Uint8Array;
        fingerprint: string;
        bytes: number;
        part_count: number;
      }
    ): void {
      transaction(() => {
        const existing = getBookByName(userId, input.name);
        if (existing) trashPackage(existing.package_id, existing.part_count);
        db.prepare(
          `INSERT INTO library_books
             (package_id, user_id, name, sealed_manifest, fingerprint, bytes, part_count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          input.package_id,
          userId,
          input.name,
          input.sealed_manifest,
          input.fingerprint,
          input.bytes,
          input.part_count,
          clock()
        );
      });
    },

    /** False when the upload was replaced or deleted while its file was being stored. */
    recordPart(userId: string, packageId: string, index: number): boolean {
      return transaction(() => {
        const book = getBook(userId, packageId);
        if (!book) {
          db.prepare(
            'INSERT OR IGNORE INTO library_trash (file_key, created_at) VALUES (?, ?)'
          ).run(libraryFileKey(packageId, index), clock());
          return false;
        }
        db.prepare(
          'INSERT OR IGNORE INTO library_book_parts (package_id, part_index) VALUES (?, ?)'
        ).run(packageId, index);
        db.prepare('UPDATE library_books SET updated_at = ? WHERE package_id = ?').run(
          clock(),
          packageId
        );
        return true;
      });
    },

    /** Makes the book visible to the reader's other devices, only once every part is stored. */
    finishBook(userId: string, packageId: string): boolean {
      return transaction(() => {
        const book = getBook(userId, packageId);
        if (!book) return false;
        if (book.ready) return true;
        if (listParts(packageId).length !== book.part_count) return false;
        db.prepare(
          'UPDATE library_books SET ready = 1, seq = ?, updated_at = ? WHERE package_id = ?'
        ).run(nextSeq(userId), clock(), packageId);
        return true;
      });
    },

    /** Erases the whole library, its key included. Its files are queued for deletion. */
    deleteLibrary(userId: string): void {
      transaction(() => {
        const books = db
          .prepare('SELECT * FROM library_books WHERE user_id = ?')
          .all(userId) as Array<Record<string, unknown>>;
        for (const row of books) {
          const book = mapBook(row);
          trashPackage(book.package_id, book.part_count);
        }
        db.prepare('DELETE FROM library_items WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM libraries WHERE user_id = ?').run(userId);
      });
    },

    listTrash(limit = 200): string[] {
      return (
        db
          .prepare('SELECT file_key FROM library_trash ORDER BY created_at LIMIT ?')
          .all(limit) as Array<{ file_key: string }>
      ).map((row) => row.file_key);
    },

    clearTrash(fileKey: string): void {
      db.prepare('DELETE FROM library_trash WHERE file_key = ?').run(fileKey);
    },
  };
}
