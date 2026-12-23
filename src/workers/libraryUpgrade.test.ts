import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import {
  buildUpdateDocumentTitleSql,
  buildUpsertDocumentMetaSql,
  CURRENT_SCHEMA_VERSION,
  runSchemaMigrations,
  type SqlQuery,
} from './storageSchema';

const TABLES = [
  'documents',
  'reading_progress',
  'reading_position',
  'document_meta',
  'deleted_documents',
  'bookmarks',
  'shelves',
  'book_shelves',
];

/** This upgrade reaches every reader, whether or not library sync is switched on. */
it('upgrades a shelf in use without changing anything on it', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('src/test/schema-v9.sql', 'utf8'));
  /** Two rows in each table, with a value of the right type in every column. */
  for (const table of TABLES) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
      type: string;
    }>;
    expect(columns.length, table).toBeGreaterThan(0);
    for (const row of ['a', 'b']) {
      db.prepare(
        `INSERT INTO ${table} VALUES (${columns.map(() => '?').join(', ')})`
      ).run(
        ...columns.map((c, i) =>
          /INT|REAL/.test(c.type) ? 40 + i : /cts_hash|doc_hash/.test(c.name) ? row : `${c.name} ${row}`
        )
      );
    }
  }
  const upgrade = () =>
    runSchemaMigrations({
      exec: (arg: unknown) => {
        if (typeof arg === 'string') return db.exec(arg);
        const o = arg as { sql: string; bind?: never[]; returnValue?: string };
        const stmt = db.prepare(o.sql);
        return o.returnValue === 'resultRows'
          ? stmt.all(...(o.bind ?? []))
          : stmt.run(...(o.bind ?? []));
      },
    });
  const everything = () =>
    Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t}`).all()]));

  const before = everything();
  upgrade();
  const expected = {
    ...before,
    document_meta: before.document_meta.map((row) => ({ ...row, details_edited_at: null })),
  };
  expect(everything()).toEqual(expected);
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: CURRENT_SCHEMA_VERSION });
  // Starting the app again changes nothing.
  upgrade();
  expect(everything()).toEqual(expected);

  // The upgraded tables take new edits.
  const run = (q: SqlQuery) => void db.prepare(q.sql).run(...q.params);
  run(buildUpdateDocumentTitleSql('a', 'New title'));
  run(buildUpsertDocumentMetaSql({ cts_hash: 'a', author: 'New author', language: null, edited: true }));
  expect(db.prepare("SELECT title FROM documents WHERE cts_hash = 'a'").get()).toEqual({
    title: 'New title',
  });
  expect(db.prepare("SELECT author FROM document_meta WHERE cts_hash = 'a'").get()).toEqual({
    author: 'New author',
  });
});
