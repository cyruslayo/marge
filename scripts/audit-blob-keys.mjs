import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dbPathArg = process.argv[2] || "server/marge-server.db";

if (!fs.existsSync(dbPathArg)) {
  console.error(`Database not found: ${dbPathArg}`);
  process.exit(2);
}

const requiredTables = ["groups", "group_revisions", "blob_objects", "group_blob_keys"];

let tmpDir = null;
let db = null;

try {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-blob-keys-"));
  const tmpDbPath = path.join(tmpDir, path.basename(dbPathArg));

  // Copy DB (and -wal/-shm if present) so source is never opened for writes.
  fs.copyFileSync(dbPathArg, tmpDbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const srcSidecar = `${dbPathArg}${suffix}`;
    if (fs.existsSync(srcSidecar)) {
      fs.copyFileSync(srcSidecar, `${tmpDbPath}${suffix}`);
    }
  }

  db = new DatabaseSync(tmpDbPath, { readOnly: false });

  // Check required tables
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${requiredTables
        .map(() => "?")
        .join(",")})`,
    )
    .all(...requiredTables);
  const present = new Set(rows.map((r) => r.name));
  const missing = requiredTables.filter((t) => !present.has(t));

  if (missing.length > 0) {
    console.error(`Missing required tables: ${missing.join(", ")}`);
    process.exitCode = 2;
    // Still close/remove in finally, but exit 2 without output JSON? Spec says exit 2 listing missing.
    // Throw a marker to skip further processing while finally cleans up.
    throw Object.assign(new Error("missing_tables"), { __missingTables: true });
  }

  // Collisions query
  const collisions = db
    .prepare(
      `SELECT key, group_concat(DISTINCT group_id) AS groups, COUNT(DISTINCT group_id) AS n, group_concat(DISTINCT source) AS sources
FROM (
 SELECT author_epub_key AS key, id AS group_id, 'groups' AS source FROM groups WHERE author_epub_key IS NOT NULL AND author_epub_key <> ''
 UNION ALL
 SELECT author_epub_key, group_id, 'group_revisions' FROM group_revisions WHERE author_epub_key IS NOT NULL AND author_epub_key <> ''
 UNION ALL
 SELECT key, group_id, 'blob_objects' FROM blob_objects WHERE group_id IS NOT NULL
 UNION ALL
 SELECT key, group_id, 'group_blob_keys' FROM group_blob_keys
) GROUP BY key HAVING COUNT(DISTINCT group_id) > 1`,
    )
    .all();

  const claimedBlobsRow = db
    .prepare(`SELECT COUNT(*) AS c FROM blob_objects WHERE group_id IS NOT NULL`)
    .get();
  const historyRowsRow = db
    .prepare(`SELECT COUNT(*) AS c FROM group_blob_keys`)
    .get();

  const output = {
    database: dbPathArg,
    required_tables: requiredTables,
    collisions,
    claimed_blobs: claimedBlobsRow?.c ?? claimedBlobsRow?.["COUNT(*)"] ?? 0,
    history_rows: historyRowsRow?.c ?? historyRowsRow?.["COUNT(*)"] ?? 0,
  };

  console.log(JSON.stringify(output, null, 2));
} catch (err) {
  if (err && err.__missingTables) {
    // process.exitCode already set to 2; message printed above
  } else {
    throw err;
  }
} finally {
  try {
    if (db) db.close();
  } catch {}
  try {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}
