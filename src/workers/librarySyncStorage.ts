/**
 * Library sync on the device: what belongs to which account, what the server last had, and the
 * merge between the two. Runs inside the storage worker, one transaction per operation.
 *
 * There is no queue of changes. A record needs sending when this device's version differs from
 * the last version shared with the server, so no way of editing a book can be forgotten.
 *
 * Two rules hold everywhere:
 *  - A book missing from this device is never read as "delete it from the account".
 *  - A book that belongs to one account is never sent to another unless the reader asks.
 */
import {
  mergeBook,
  mergePlace,
  parseBookRecord,
  parseCoverRecord,
  parsePlaceRecord,
  sameBook,
  samePlace,
  spotElsewhere,
  type BookRecord,
  type CoverRecord,
  type PlaceRecord,
} from '../core/librarySync/records';
import type {
  LibraryKind,
  LibraryPackageWire,
  LibraryPlace,
  LibraryPushRecord,
  LibraryRecordWire,
} from '../core/librarySync/protocol';
import type { StoredDocumentWithProgress } from './rpcTypes';
import type { SqlBindValue } from './storageSchema';

export interface LibraryDb {
  query(sql: string, params?: SqlBindValue[]): Record<string, unknown>[];
  run(sql: string, params?: SqlBindValue[]): void;
  transaction<T>(fn: () => T): T;
}

export interface LibraryAccount {
  library_id: string | null;
  enabled: boolean;
  /** The reader has answered the question on this device. */
  asked: boolean;
  cursor: number;
  last_full_at: number;
  last_synced_at: number | null;
}

/** Why a book on this device stays out of the account's library. */
export type LibrarySkip = 'reader' | 'account' | 'circle';

export interface NewBook {
  cts_hash: string;
  title: string;
  /** Kept with another account that uses this device. */
  other_account: boolean;
}

export interface CloudBook extends StoredDocumentWithProgress {
  /** Null while the device that has the book is still uploading it. */
  package_id: string | null;
  package_bytes: number;
  cover: CoverRecord | null;
}

export interface LibraryShelf {
  cloud: CloudBook[];
  /** Taken off this device, still kept with the account. */
  removed: Array<{ cts_hash: string; title: string }>;
  skipped: Array<{ cts_hash: string; title: string; reason: LibrarySkip }>;
  uploads_waiting: number;
  problems: Array<{ cts_hash: string; title: string; problem: string }>;
}

export interface LibraryPending {
  records: LibraryPushRecord[];
  covers: Array<{ cts_hash: string; opfs_cts_path: string; cover_asset_id: string; base_seq: number }>;
  uploads: Array<{ cts_hash: string; opfs_cts_path: string }>;
}

export interface ReceiveResult {
  changed: boolean;
  /** Another device left off somewhere else in these books. */
  elsewhere: Array<{ cts_hash: string; block_index: number }>;
  /** Covers the reader chose on another device, to store beside the book. */
  covers: Array<{ cts_hash: string; cover: CoverRecord }>;
}

interface BaseRow<T> {
  seq: number;
  data: T;
}

interface LocalBook {
  opfs_cts_path: string;
  book: BookRecord;
  place: PlaceRecord;
}

const LIVE = `d.cts_hash NOT IN (SELECT cts_hash FROM deleted_documents)
  AND d.cts_hash NOT IN (SELECT cts_hash FROM sample_books)`;

function num(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function str(value: unknown): string | null {
  return value == null ? null : String(value);
}

function readLocal(db: LibraryDb, ctsHash: string): LocalBook | null {
  const row = db.query(
    `SELECT d.title, d.opfs_cts_path, d.total_blocks, d.created_at,
            m.author, m.language, m.cover_asset_id, m.details_edited_at,
            m.progress_pct, m.finished_at, m.last_opened_at,
            p.high_water_block, p.high_water_offset,
            s.chapter_index, s.block_index, s.chapter_ratio, s.updated_at AS spot_at
     FROM documents d
     LEFT JOIN document_meta m ON m.cts_hash = d.cts_hash
     LEFT JOIN reading_progress p ON p.cts_hash = d.cts_hash
     LEFT JOIN reading_position s ON s.cts_hash = d.cts_hash
     WHERE d.cts_hash = ? AND ${LIVE}`,
    [ctsHash]
  )[0];
  if (!row) return null;
  return {
    opfs_cts_path: String(row.opfs_cts_path),
    book: {
      title: String(row.title),
      author: str(row.author),
      language: str(row.language),
      cover_asset_id: str(row.cover_asset_id),
      total_blocks: Number(row.total_blocks),
      added_at: Number(row.created_at),
      edited_at: num(row.details_edited_at),
    },
    place: {
      far_block: Number(row.high_water_block ?? 0),
      far_offset: Number(row.high_water_offset ?? 0),
      spot:
        row.block_index == null
          ? null
          : {
              chapter_index: Number(row.chapter_index),
              block_index: Number(row.block_index),
              chapter_ratio: Number(row.chapter_ratio ?? 0),
              pct: num(row.progress_pct),
              at: Number(row.spot_at),
            },
      finished_at: num(row.finished_at),
      last_opened_at: num(row.last_opened_at),
    },
  };
}

function writeLocalBook(db: LibraryDb, ctsHash: string, book: BookRecord): void {
  db.run('UPDATE documents SET title = ?, created_at = ? WHERE cts_hash = ?', [
    book.title,
    book.added_at,
    ctsHash,
  ]);
  db.run(
    `INSERT INTO document_meta (cts_hash, author, language, cover_asset_id, details_edited_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(cts_hash) DO UPDATE SET
       author = excluded.author,
       language = excluded.language,
       cover_asset_id = excluded.cover_asset_id,
       details_edited_at = excluded.details_edited_at`,
    [ctsHash, book.author, book.language, book.cover_asset_id, book.edited_at]
  );
}

function writeLocalPlace(db: LibraryDb, ctsHash: string, place: PlaceRecord): void {
  const activeAt = Math.max(place.last_opened_at ?? 0, place.spot?.at ?? 0);
  db.run(
    `INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cts_hash) DO UPDATE SET
       high_water_block = excluded.high_water_block,
       high_water_offset = excluded.high_water_offset,
       updated_at = excluded.updated_at`,
    [ctsHash, place.far_block, place.far_offset, activeAt]
  );
  if (place.spot) {
    db.run(
      `INSERT INTO reading_position (cts_hash, chapter_index, block_index, chapter_ratio, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(cts_hash) DO UPDATE SET
         chapter_index = excluded.chapter_index,
         block_index = excluded.block_index,
         chapter_ratio = excluded.chapter_ratio,
         updated_at = excluded.updated_at`,
      [
        ctsHash,
        place.spot.chapter_index,
        place.spot.block_index,
        place.spot.chapter_ratio,
        place.spot.at,
      ]
    );
  }
  db.run(
    `INSERT INTO document_meta (cts_hash, progress_pct, finished_at, last_opened_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cts_hash) DO UPDATE SET
       progress_pct = COALESCE(excluded.progress_pct, document_meta.progress_pct),
       finished_at = excluded.finished_at,
       last_opened_at = excluded.last_opened_at`,
    [ctsHash, place.spot?.pct ?? null, place.finished_at, place.last_opened_at]
  );
}

function readBase<T>(
  db: LibraryDb,
  userId: string,
  kind: LibraryKind,
  id: string,
  parse: (value: unknown) => T | null
): BaseRow<T> | null {
  const row = db.query(
    'SELECT seq, data FROM library_records WHERE user_id = ? AND kind = ? AND id = ?',
    [userId, kind, id]
  )[0];
  if (!row) return null;
  const data = parse(JSON.parse(String(row.data)));
  return data ? { seq: Number(row.seq), data } : null;
}

function writeBase(
  db: LibraryDb,
  userId: string,
  kind: LibraryKind,
  id: string,
  seq: number,
  data: unknown
): void {
  db.run(
    `INSERT INTO library_records (user_id, kind, id, seq, data) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, kind, id) DO UPDATE SET seq = excluded.seq, data = excluded.data`,
    [userId, kind, id, seq, JSON.stringify(data)]
  );
}

/** The place other devices passed on, whether or not the book is on this one yet. */
function readRelayed(db: LibraryDb, userId: string, ctsHash: string): PlaceRecord | null {
  const row = db.query('SELECT data FROM library_places WHERE user_id = ? AND cts_hash = ?', [
    userId,
    ctsHash,
  ])[0];
  return row ? parsePlaceRecord(JSON.parse(String(row.data))) : null;
}

function writeRelayed(db: LibraryDb, userId: string, ctsHash: string, place: PlaceRecord): void {
  db.run(
    `INSERT INTO library_places (user_id, cts_hash, data) VALUES (?, ?, ?)
     ON CONFLICT(user_id, cts_hash) DO UPDATE SET data = excluded.data`,
    [userId, ctsHash, JSON.stringify(place)]
  );
}

/** The newest place known for a book that is not on this device. */
function readAwayPlace(db: LibraryDb, userId: string, ctsHash: string): PlaceRecord | null {
  const synced = readBase(db, userId, 'place', ctsHash, parsePlaceRecord)?.data ?? null;
  const relayed = readRelayed(db, userId, ctsHash);
  return synced && relayed ? mergePlace(synced, relayed, null) : (relayed ?? synced);
}

/** Applies a merge of the synced versions over what this device has. */
function applyMerge(
  db: LibraryDb,
  userId: string,
  ctsHash: string,
  local: LocalBook,
  remote: { book?: BookRecord; place?: PlaceRecord },
  base: { book: BookRecord | null; place: PlaceRecord | null }
): boolean {
  let changed = false;
  if (remote.book) {
    const { merged, displaced } = mergeBook(local.book, remote.book, base.book);
    if (displaced) {
      db.run(
        'INSERT INTO library_kept (user_id, cts_hash, data, kept_at) VALUES (?, ?, ?, ?)',
        [userId, ctsHash, JSON.stringify(displaced), Date.now()]
      );
    }
    if (!sameBook(merged, local.book)) {
      writeLocalBook(db, ctsHash, merged);
      changed = true;
    }
  }
  if (remote.place) {
    const merged = mergePlace(local.place, remote.place, base.place);
    if (!samePlace(merged, local.place)) {
      writeLocalPlace(db, ctsHash, merged);
      changed = true;
    }
  }
  return changed;
}

/**
 * Notices books that came to or left this device since the last look. A book that comes back,
 * by download, import or Undo, meets its synced version as a stranger: a fresh import has the
 * title from the file, and that must not count as an edit.
 */
function refreshPresence(db: LibraryDb, userId: string): boolean {
  let changed = false;
  const rows = db.query(
    `SELECT b.cts_hash, b.had_local, b.gone,
            EXISTS (SELECT 1 FROM documents d WHERE d.cts_hash = b.cts_hash AND ${LIVE}) AS live
     FROM library_books b WHERE b.user_id = ? AND b.skip IS NULL`,
    [userId]
  );
  for (const row of rows) {
    const ctsHash = String(row.cts_hash);
    const live = Number(row.live) === 1;
    const settled = Number(row.had_local) === 1 && Number(row.gone) === 0;
    if (live && !settled) {
      const local = readLocal(db, ctsHash)!;
      const book = readBase(db, userId, 'book', ctsHash, parseBookRecord);
      const place = readAwayPlace(db, userId, ctsHash);
      changed =
        applyMerge(
          db,
          userId,
          ctsHash,
          local,
          { book: book?.data, place: place ?? undefined },
          { book: null, place: null }
        ) || changed;
      db.run(
        'UPDATE library_books SET had_local = 1, gone = 0 WHERE user_id = ? AND cts_hash = ?',
        [userId, ctsHash]
      );
    } else if (!live && settled) {
      db.run('UPDATE library_books SET gone = 1 WHERE user_id = ? AND cts_hash = ?', [
        userId,
        ctsHash,
      ]);
    }
  }
  return changed;
}

function ownedByOther(db: LibraryDb, userId: string, ctsHash: string): boolean {
  return (
    db.query(
      `SELECT 1 FROM library_books
       WHERE cts_hash = ? AND user_id <> ? AND skip IS NULL AND had_local = 1 LIMIT 1`,
      [ctsHash, userId]
    ).length > 0
  );
}

function insertBook(db: LibraryDb, userId: string, ctsHash: string, skip: LibrarySkip | null): void {
  db.run(
    `INSERT INTO library_books (user_id, cts_hash, skip) VALUES (?, ?, ?)
     ON CONFLICT(user_id, cts_hash) DO UPDATE SET skip = excluded.skip`,
    [userId, ctsHash, skip]
  );
}

function liveSynced(db: LibraryDb, userId: string): string[] {
  return db
    .query(
      `SELECT d.cts_hash FROM documents d
       JOIN library_books b ON b.cts_hash = d.cts_hash AND b.user_id = ? AND b.skip IS NULL
       WHERE ${LIVE} ORDER BY d.created_at, d.cts_hash`,
      [userId]
    )
    .map((row) => String(row.cts_hash));
}

const operations = {
  account(db: LibraryDb, { user_id }: { user_id: string }): LibraryAccount | null {
    const row = db.query('SELECT * FROM library_accounts WHERE user_id = ?', [user_id])[0];
    if (!row) return null;
    return {
      library_id: str(row.library_id),
      enabled: Number(row.enabled) === 1,
      asked: Number(row.asked) === 1,
      cursor: Number(row.cursor),
      last_full_at: Number(row.last_full_at),
      last_synced_at: num(row.last_synced_at),
    };
  },

  /** Books on this device that this account has not been given an answer about. */
  newBooks(db: LibraryDb, { user_id }: { user_id: string }): NewBook[] {
    return db
      .query(
        `SELECT d.cts_hash, d.title, c.cts_hash AS circle FROM documents d
         LEFT JOIN circle_books c ON c.cts_hash = d.cts_hash
         WHERE ${LIVE} AND d.cts_hash NOT IN (SELECT cts_hash FROM library_books WHERE user_id = ?)
         ORDER BY d.created_at, d.cts_hash`,
        [user_id]
      )
      .filter((row) => row.circle == null)
      .map((row) => ({
        cts_hash: String(row.cts_hash),
        title: String(row.title),
        other_account: ownedByOther(db, user_id, String(row.cts_hash)),
      }));
  },

  /** Turns sync on here. What happens to the books already on the device is settled with it. */
  enable(
    db: LibraryDb,
    input: { user_id: string; library_id: string; add: string[]; skip: string[] }
  ): { ok: true } {
    const { user_id, library_id } = input;
    const known = operations.account(db, { user_id });
    if (known?.library_id !== library_id) {
      // Another library, or none before: nothing remembered about the server still holds.
      db.run('DELETE FROM library_records WHERE user_id = ?', [user_id]);
      db.run('DELETE FROM library_books WHERE user_id = ?', [user_id]);
      db.run('DELETE FROM library_places WHERE user_id = ?', [user_id]);
    }
    db.run(
      `INSERT INTO library_accounts (user_id, library_id, enabled, asked) VALUES (?, ?, 1, 1)
       ON CONFLICT(user_id) DO UPDATE SET
         library_id = excluded.library_id, enabled = 1, asked = 1, cursor = 0, last_full_at = 0`,
      [user_id, library_id]
    );
    for (const id of input.add) insertBook(db, user_id, id, null);
    for (const id of input.skip) insertBook(db, user_id, id, 'reader');
    return { ok: true };
  },

  decline(db: LibraryDb, { user_id }: { user_id: string }): { ok: true } {
    db.run(
      `INSERT INTO library_accounts (user_id, enabled, asked) VALUES (?, 0, 1)
       ON CONFLICT(user_id) DO UPDATE SET enabled = 0, asked = 1`,
      [user_id]
    );
    return { ok: true };
  },

  /** Stops syncing. The books and places on this device are not touched. */
  disable(db: LibraryDb, { user_id }: { user_id: string }): { ok: true } {
    db.run(
      `UPDATE library_accounts SET enabled = 0, asked = 1, library_id = NULL, cursor = 0,
         last_full_at = 0, last_synced_at = NULL WHERE user_id = ?`,
      [user_id]
    );
    db.run('DELETE FROM library_records WHERE user_id = ?', [user_id]);
    db.run('DELETE FROM library_books WHERE user_id = ?', [user_id]);
    db.run('DELETE FROM library_places WHERE user_id = ?', [user_id]);
    return { ok: true };
  },

  claim(
    db: LibraryDb,
    input: { user_id: string; books: Array<{ cts_hash: string; skip: LibrarySkip | null }> }
  ): { ok: true } {
    for (const book of input.books) {
      insertBook(db, input.user_id, book.cts_hash, book.skip);
      if (book.skip === 'circle') {
        db.run('INSERT OR IGNORE INTO circle_books (cts_hash) VALUES (?)', [book.cts_hash]);
      }
    }
    return { ok: true };
  },

  /** What this device has that the server does not. */
  pending(db: LibraryDb, { user_id }: { user_id: string }): LibraryPending {
    refreshPresence(db, user_id);
    const out: LibraryPending = { records: [], covers: [], uploads: [] };
    for (const id of liveSynced(db, user_id)) {
      const local = readLocal(db, id)!;
      const book = readBase(db, user_id, 'book', id, parseBookRecord);
      if (!book || book.seq === 0 || !sameBook(book.data, local.book)) {
        out.records.push({ kind: 'book', id, base_seq: book?.seq ?? 0, data: local.book });
      }
      const place = readBase(db, user_id, 'place', id, parsePlaceRecord);
      if (!place || place.seq === 0 || !samePlace(place.data, local.place)) {
        out.records.push({ kind: 'place', id, base_seq: place?.seq ?? 0, data: local.place });
      }
      const coverId = local.book.cover_asset_id;
      const cover = readBase(db, user_id, 'cover', id, parseCoverRecord);
      if (coverId && (!cover || cover.seq === 0 || cover.data.asset_id !== coverId)) {
        out.covers.push({
          cts_hash: id,
          opfs_cts_path: local.opfs_cts_path,
          cover_asset_id: coverId,
          base_seq: cover?.seq ?? 0,
        });
      }
      const state = db.query(
        'SELECT package_id FROM library_books WHERE user_id = ? AND cts_hash = ?',
        [user_id, id]
      )[0];
      if (state?.package_id == null) {
        out.uploads.push({ cts_hash: id, opfs_cts_path: local.opfs_cts_path });
      }
    }
    return out;
  },

  /** Places the other devices have not been told about, the book being read first. */
  unsentPlaces(
    db: LibraryDb,
    { user_id, limit }: { user_id: string; limit: number }
  ): { places: Array<{ id: string; data: PlaceRecord }> } {
    refreshPresence(db, user_id);
    const places: Array<{ id: string; data: PlaceRecord }> = [];
    for (const id of liveSynced(db, user_id)) {
      const { place } = readLocal(db, id)!;
      if (!place.spot) continue;
      const relayed = readRelayed(db, user_id, id);
      if (!relayed || !samePlace(relayed, place)) places.push({ id, data: place });
    }
    places.sort((a, b) => (b.data.last_opened_at ?? 0) - (a.data.last_opened_at ?? 0));
    return { places: places.slice(0, limit) };
  },

  /**
   * Takes in what the relay answered. There is no shared version to compare with here, so the
   * latest place wins: an old note must not look like news to a device that has since moved on.
   */
  takePlaces(
    db: LibraryDb,
    { user_id, sent, places }: { user_id: string; sent: LibraryPlace[]; places: LibraryPlace[] }
  ): Pick<ReceiveResult, 'changed' | 'elsewhere'> {
    const out: Pick<ReceiveResult, 'changed' | 'elsewhere'> = {
      changed: refreshPresence(db, user_id),
      elsewhere: [],
    };
    const answered = new Set(places.map((p) => p.id));
    for (const { id, data } of sent) {
      const place = answered.has(id) ? null : parsePlaceRecord(data);
      if (place) writeRelayed(db, user_id, id, place);
    }
    for (const { id, data } of places) {
      const place = parsePlaceRecord(data);
      if (!place) continue;
      writeRelayed(db, user_id, id, place);
      const state = db.query(
        'SELECT skip, had_local FROM library_books WHERE user_id = ? AND cts_hash = ?',
        [user_id, id]
      )[0];
      if (!state || state.skip != null) continue;
      const local = readLocal(db, id);
      if (!local) {
        out.changed = true;
        continue;
      }
      const merged = mergePlace(local.place, place, null);
      if (samePlace(merged, local.place)) continue;
      const spot = spotElsewhere(local.place.spot, merged.spot, local.place.spot);
      if (spot) out.elsewhere.push({ cts_hash: id, block_index: spot.block_index });
      writeLocalPlace(db, id, merged);
      out.changed = true;
    }
    return out;
  },

  /** Takes in the server's versions. `cursor` is stored in the same transaction as the changes. */
  receive(
    db: LibraryDb,
    input: {
      user_id: string;
      records: LibraryRecordWire[];
      packages: LibraryPackageWire[];
      cursor?: number;
    }
  ): ReceiveResult {
    const { user_id } = input;
    const out: ReceiveResult = { changed: refreshPresence(db, user_id), elsewhere: [], covers: [] };

    for (const { kind, id, seq, data } of input.records) {
      const state = db.query(
        `SELECT b.skip, b.had_local, b.gone FROM library_books b WHERE b.user_id = ? AND b.cts_hash = ?`,
        [user_id, id]
      )[0];
      const local = readLocal(db, id);
      if (!state) insertBook(db, user_id, id, local && ownedByOther(db, user_id, id) ? 'account' : null);
      const settled = !!state && state.skip == null && !!local && Number(state.had_local) === 1;

      if (kind === 'cover') {
        const cover = parseCoverRecord(data);
        if (!cover) continue;
        writeBase(db, user_id, kind, id, seq, cover);
        out.covers.push({ cts_hash: id, cover });
        out.changed = true;
        continue;
      }

      const bookBase = readBase(db, user_id, 'book', id, parseBookRecord);
      const placeBase = readBase(db, user_id, 'place', id, parsePlaceRecord);
      const known = kind === 'book' ? bookBase : placeBase;
      const parsed = kind === 'book' ? parseBookRecord(data) : parsePlaceRecord(data);
      if (!parsed) continue;
      writeBase(db, user_id, kind, id, seq, parsed);
      // Older than what this device already shared: the server was restored from a backup. This
      // device's version stays, and now differs from the server's, so it is sent again.
      if (known && seq < known.seq) continue;

      if (!settled) {
        out.changed = true;
        continue;
      }
      if (kind === 'place') {
        const spot = spotElsewhere(
          local.place.spot,
          (parsed as PlaceRecord).spot,
          placeBase?.data.spot ?? null
        );
        if (spot) out.elsewhere.push({ cts_hash: id, block_index: spot.block_index });
      }
      const applied = applyMerge(
        db,
        user_id,
        id,
        local,
        kind === 'book' ? { book: parsed as BookRecord } : { place: parsed as PlaceRecord },
        { book: bookBase?.data ?? null, place: placeBase?.data ?? null }
      );
      out.changed = applied || out.changed;
    }

    for (const item of input.packages) {
      const local = readLocal(db, item.id);
      const state = db.query(
        'SELECT 1 FROM library_books WHERE user_id = ? AND cts_hash = ?',
        [user_id, item.id]
      )[0];
      if (!state) {
        insertBook(db, user_id, item.id, local && ownedByOther(db, user_id, item.id) ? 'account' : null);
      }
      operations.packageReady(db, {
        user_id,
        cts_hash: item.id,
        package_id: item.package_id,
        bytes: item.bytes,
      });
      out.changed = true;
    }

    // Books that were here before their synced version arrived meet it now.
    out.changed = refreshPresence(db, user_id) || out.changed;
    if (input.cursor !== undefined) {
      db.run('UPDATE library_accounts SET cursor = ? WHERE user_id = ?', [input.cursor, user_id]);
    }
    return out;
  },

  /** The server accepted these versions. Later edits on this device still count as unsent. */
  acknowledge(
    db: LibraryDb,
    input: {
      user_id: string;
      records: Array<{ kind: LibraryKind; id: string; seq: number; data: unknown }>;
    }
  ): { ok: true } {
    for (const { kind, id, seq, data } of input.records) {
      writeBase(db, input.user_id, kind, id, seq, data);
    }
    return { ok: true };
  },

  /** After reading the whole library: anything the server no longer has must be sent again. */
  finishFull(
    db: LibraryDb,
    input: { user_id: string; records: string[]; packages: string[]; now: number }
  ): { ok: true } {
    const records = new Set(input.records);
    const packages = new Set(input.packages);
    for (const row of db.query('SELECT kind, id FROM library_records WHERE user_id = ?', [
      input.user_id,
    ])) {
      if (records.has(`${row.kind}:${row.id}`)) continue;
      db.run('UPDATE library_records SET seq = 0 WHERE user_id = ? AND kind = ? AND id = ?', [
        input.user_id,
        String(row.kind),
        String(row.id),
      ]);
    }
    for (const row of db.query(
      'SELECT cts_hash FROM library_books WHERE user_id = ? AND package_id IS NOT NULL',
      [input.user_id]
    )) {
      if (packages.has(String(row.cts_hash))) continue;
      db.run('UPDATE library_books SET package_id = NULL WHERE user_id = ? AND cts_hash = ?', [
        input.user_id,
        String(row.cts_hash),
      ]);
    }
    db.run('UPDATE library_accounts SET last_full_at = ? WHERE user_id = ?', [
      input.now,
      input.user_id,
    ]);
    return { ok: true };
  },

  synced(db: LibraryDb, input: { user_id: string; now: number }): { ok: true } {
    db.run('UPDATE library_accounts SET last_synced_at = ? WHERE user_id = ?', [
      input.now,
      input.user_id,
    ]);
    return { ok: true };
  },

  packageReady(
    db: LibraryDb,
    input: { user_id: string; cts_hash: string; package_id: string; bytes: number }
  ): { ok: true } {
    db.run(
      `UPDATE library_books SET package_id = ?, package_bytes = ?, problem = NULL
       WHERE user_id = ? AND cts_hash = ?`,
      [input.package_id, input.bytes, input.user_id, input.cts_hash]
    );
    return { ok: true };
  },

  setProblem(
    db: LibraryDb,
    input: { user_id: string; cts_hash: string; problem: string | null }
  ): { ok: true } {
    db.run('UPDATE library_books SET problem = ? WHERE user_id = ? AND cts_hash = ?', [
      input.problem,
      input.user_id,
      input.cts_hash,
    ]);
    return { ok: true };
  },

  shelf(db: LibraryDb, { user_id }: { user_id: string }): LibraryShelf {
    const out: LibraryShelf = {
      cloud: [],
      removed: [],
      skipped: [],
      uploads_waiting: 0,
      problems: [],
    };
    for (const row of db.query('SELECT * FROM library_books WHERE user_id = ?', [user_id])) {
      const id = String(row.cts_hash);
      const local = readLocal(db, id);
      const book = readBase(db, user_id, 'book', id, parseBookRecord)?.data ?? null;
      const title = local?.book.title ?? book?.title;
      if (!title) continue;
      if (local) {
        if (row.skip != null) {
          out.skipped.push({ cts_hash: id, title, reason: String(row.skip) as LibrarySkip });
        } else if (row.package_id == null) {
          if (row.problem != null) {
            out.problems.push({ cts_hash: id, title, problem: String(row.problem) });
          } else {
            out.uploads_waiting += 1;
          }
        }
        continue;
      }
      if (!book) continue;
      if (Number(row.had_local) === 1) {
        out.removed.push({ cts_hash: id, title });
        continue;
      }
      const place = readAwayPlace(db, user_id, id);
      out.cloud.push({
        cts_hash: id,
        title: book.title,
        opfs_cts_path: '',
        total_blocks: book.total_blocks,
        shingle_signature: [],
        created_at: book.added_at,
        high_water_block: place?.far_block ?? 0,
        high_water_offset: place?.far_offset ?? 0,
        progress_updated_at: place?.spot?.at ?? book.added_at,
        author: book.author,
        language: book.language,
        cover_asset_id: book.cover_asset_id,
        progress_pct: place?.spot?.pct ?? null,
        finished_at: place?.finished_at ?? null,
        last_opened_at: place?.last_opened_at ?? null,
        package_id: str(row.package_id),
        package_bytes: Number(row.package_bytes ?? 0),
        cover: readBase(db, user_id, 'cover', id, parseCoverRecord)?.data ?? null,
      });
    }
    return out;
  },

  /** Puts a downloaded book on the shelf, at the place the reader left it. */
  install(
    db: LibraryDb,
    input: {
      user_id: string;
      cts_hash: string;
      opfs_cts_path: string;
      total_blocks: number;
      shingle_signature: number[];
    }
  ): { ok: boolean } {
    const book = readBase(db, input.user_id, 'book', input.cts_hash, parseBookRecord);
    // Sync was turned off, or the account changed, while the book was downloading.
    if (!book) return { ok: false };
    db.run('DELETE FROM deleted_documents WHERE cts_hash = ?', [input.cts_hash]);
    db.run(
      `INSERT INTO documents (cts_hash, title, opfs_cts_path, total_blocks, shingle_signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cts_hash) DO UPDATE SET opfs_cts_path = excluded.opfs_cts_path`,
      [
        input.cts_hash,
        book.data.title,
        input.opfs_cts_path,
        input.total_blocks,
        JSON.stringify(input.shingle_signature),
        book.data.added_at,
      ]
    );
    db.run(
      `INSERT OR IGNORE INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at)
       VALUES (?, 0, 0, ?)`,
      [input.cts_hash, book.data.added_at]
    );
    refreshPresence(db, input.user_id);
    return { ok: true };
  },

  /** Shows a removed book on the shelf again, ready to download. */
  putBack(db: LibraryDb, input: { user_id: string; cts_hash: string }): { ok: true } {
    db.run(
      'UPDATE library_books SET had_local = 0, gone = 0 WHERE user_id = ? AND cts_hash = ?',
      [input.user_id, input.cts_hash]
    );
    return { ok: true };
  },
};

export type LibraryOperations = typeof operations;
export type LibraryOperation = keyof LibraryOperations;
export type LibraryInput<K extends LibraryOperation> = Parameters<LibraryOperations[K]>[1];
export type LibraryOutput<K extends LibraryOperation> = ReturnType<LibraryOperations[K]>;

/** Runs one operation. Either all of it happens or none of it does. */
export function runLibraryOperation<K extends LibraryOperation>(
  db: LibraryDb,
  op: K,
  input: LibraryInput<K>
): LibraryOutput<K> {
  const run = operations[op] as (db: LibraryDb, input: LibraryInput<K>) => LibraryOutput<K>;
  if (typeof run !== 'function') throw new Error(`Unknown library operation: ${String(op)}`);
  return db.transaction(() => run(db, input));
}
