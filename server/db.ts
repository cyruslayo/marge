import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type GroupMode = 'byo_epub' | 'author_beta';
export type PlanTier = 'free' | 'book_club_pro' | 'author_pass';

export interface GroupRecord {
  id: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key: string | null;
  plan_tier: PlanTier;
  paystack_reference: string | null;
  created_at: number;
}

export interface CreateGroupInput {
  id: string;
  mode: GroupMode;
  title: string;
  cts_hash: string;
  shingle_signature: number[];
  host_user_id: string;
  author_epub_key?: string | null;
  plan_tier?: PlanTier;
  created_at?: number;
}

export interface SyncedAnnotationRecord {
  id: string;
  group_id: string;
  doc_hash: string;
  author_id: string;
  payload_json: string;
  created_at: number;
}

export interface ProgressSnapshotRecord {
  group_id: string;
  user_id: string;
  high_water_block: number;
  total_blocks: number;
  updated_at: number;
}

export interface ServerRepository {
  createGroup(input: CreateGroupInput): GroupRecord;
  getGroup(id: string): GroupRecord | null;
  getGroupByPaystackReference(reference: string): GroupRecord | null;
  updateGroupPlan(id: string, planTier: PlanTier, paystackReference?: string | null): GroupRecord | null;
  upsertAnnotation(
    groupId: string,
    docHash: string,
    authorId: string,
    id: string,
    payload: unknown,
    createdAt?: number
  ): SyncedAnnotationRecord;
  listAnnotations(groupId: string): SyncedAnnotationRecord[];
  upsertProgress(
    groupId: string,
    userId: string,
    highWaterBlock: number,
    totalBlocks: number
  ): ProgressSnapshotRecord;
  listProgress(groupId: string): ProgressSnapshotRecord[];
  close(): void;
}

const SERVER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  mode TEXT CHECK(mode IN ('byo_epub', 'author_beta')) NOT NULL,
  title TEXT NOT NULL,
  cts_hash TEXT NOT NULL,
  shingle_signature TEXT NOT NULL,
  host_user_id TEXT NOT NULL,
  author_epub_key TEXT,
  plan_tier TEXT NOT NULL DEFAULT 'free',
  paystack_reference TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS synced_annotations (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  doc_hash TEXT NOT NULL,
  author_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_synced_annotations_group
  ON synced_annotations(group_id, created_at);

CREATE TABLE IF NOT EXISTS reading_progress_snapshots (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  high_water_block INTEGER NOT NULL,
  total_blocks INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
`;

function mapGroupRow(row: Record<string, unknown>): GroupRecord {
  let sig: number[] = [];
  if (typeof row.shingle_signature === 'string') {
    try {
      const parsed = JSON.parse(row.shingle_signature);
      if (Array.isArray(parsed)) {
        sig = parsed.map((n) => Number(n));
      }
    } catch {
      sig = [];
    }
  }
  return {
    id: String(row.id),
    mode: row.mode as GroupMode,
    title: String(row.title),
    cts_hash: String(row.cts_hash),
    shingle_signature: sig,
    host_user_id: String(row.host_user_id),
    author_epub_key: row.author_epub_key != null ? String(row.author_epub_key) : null,
    plan_tier: (row.plan_tier as PlanTier) ?? 'free',
    paystack_reference: row.paystack_reference != null ? String(row.paystack_reference) : null,
    created_at: Number(row.created_at),
  };
}

export function createServerRepository(
  dbPath: string = path.resolve(process.cwd(), 'server/marge-server.db')
): ServerRepository {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SERVER_SCHEMA_SQL);

  const stmtInsertGroup = db.prepare(`
    INSERT INTO groups (
      id, mode, title, cts_hash, shingle_signature, host_user_id,
      author_epub_key, plan_tier, paystack_reference, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtGetGroup = db.prepare('SELECT * FROM groups WHERE id = ?');
  const stmtGetGroupByRef = db.prepare('SELECT * FROM groups WHERE paystack_reference = ?');
  const stmtUpdatePlan = db.prepare(`
    UPDATE groups
    SET plan_tier = ?,
        paystack_reference = COALESCE(?, paystack_reference)
    WHERE id = ?
  `);
  const stmtUpsertAnnotation = db.prepare(`
    INSERT OR REPLACE INTO synced_annotations (
      id, group_id, doc_hash, author_id, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtListAnnotations = db.prepare(`
    SELECT id, group_id, doc_hash, author_id, payload_json, created_at
    FROM synced_annotations
    WHERE group_id = ?
    ORDER BY created_at ASC, id ASC
  `);
  const stmtUpsertProgress = db.prepare(`
    INSERT INTO reading_progress_snapshots (
      group_id, user_id, high_water_block, total_blocks, updated_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      high_water_block = MAX(reading_progress_snapshots.high_water_block, excluded.high_water_block),
      total_blocks = excluded.total_blocks,
      updated_at = excluded.updated_at
  `);
  const stmtListProgress = db.prepare(`
    SELECT group_id, user_id, high_water_block, total_blocks, updated_at
    FROM reading_progress_snapshots
    WHERE group_id = ?
    ORDER BY high_water_block DESC, updated_at DESC
  `);

  return {
    createGroup(input) {
      const createdAt = input.created_at ?? Date.now();
      // Zero-hosting guarantee: byo_epub groups never store an epub key.
      const epubKey = input.mode === 'byo_epub' ? null : (input.author_epub_key ?? null);
      const planTier = input.plan_tier ?? 'free';

      stmtInsertGroup.run(
        input.id,
        input.mode,
        input.title,
        input.cts_hash,
        JSON.stringify(input.shingle_signature),
        input.host_user_id,
        epubKey,
        planTier,
        null,
        createdAt
      );
      return this.getGroup(input.id)!;
    },

    getGroup(id) {
      const row = stmtGetGroup.get(id) as Record<string, unknown> | undefined;
      return row ? mapGroupRow(row) : null;
    },

    getGroupByPaystackReference(reference) {
      const row = stmtGetGroupByRef.get(reference) as Record<string, unknown> | undefined;
      return row ? mapGroupRow(row) : null;
    },

    updateGroupPlan(id, planTier, paystackReference = null) {
      stmtUpdatePlan.run(planTier, paystackReference, id);
      return this.getGroup(id);
    },

    upsertAnnotation(groupId, docHash, authorId, id, payload, createdAt = Date.now()) {
      const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
      stmtUpsertAnnotation.run(id, groupId, docHash, authorId, payloadJson, createdAt);
      return {
        id,
        group_id: groupId,
        doc_hash: docHash,
        author_id: authorId,
        payload_json: payloadJson,
        created_at: createdAt,
      };
    },

    listAnnotations(groupId) {
      const rows = stmtListAnnotations.all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        group_id: String(row.group_id),
        doc_hash: String(row.doc_hash),
        author_id: String(row.author_id),
        payload_json: String(row.payload_json),
        created_at: Number(row.created_at),
      }));
    },

    upsertProgress(groupId, userId, highWaterBlock, totalBlocks) {
      const updatedAt = Date.now();
      stmtUpsertProgress.run(groupId, userId, highWaterBlock, totalBlocks, updatedAt);
      return {
        group_id: groupId,
        user_id: userId,
        high_water_block: highWaterBlock,
        total_blocks: totalBlocks,
        updated_at: updatedAt,
      };
    },

    listProgress(groupId) {
      const rows = stmtListProgress.all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        group_id: String(row.group_id),
        user_id: String(row.user_id),
        high_water_block: Number(row.high_water_block),
        total_blocks: Number(row.total_blocks),
        updated_at: Number(row.updated_at),
      }));
    },

    close() {
      db.close();
    },
  };
}
