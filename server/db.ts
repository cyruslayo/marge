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
  progress_pct: number | null;
  updated_at: number;
  display_name: string | null;
  color: string | null;
}

export interface MemberRecord {
  group_id: string;
  user_id: string;
  display_name: string | null;
  color: string | null;
  joined_at: number;
  last_seen_at: number;
  progress_pct: number | null;
  high_water_block: number | null;
  total_blocks: number | null;
}

export interface MemberUpsertInput {
  display_name?: string | null;
  color?: string | null;
}

export interface GroupSummaryRecord {
  member_count: number;
  members: Array<Pick<MemberRecord, 'user_id' | 'display_name' | 'color' | 'progress_pct'>>;
  new_annotation_count: number;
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
    totalBlocks: number,
    progressPct?: number | null
  ): ProgressSnapshotRecord;
  listProgress(groupId: string): ProgressSnapshotRecord[];
  upsertMember(groupId: string, userId: string, input?: MemberUpsertInput): MemberRecord;
  listMembers(groupId: string): MemberRecord[];
  summarizeGroup(groupId: string, since: number, excludeAuthors?: string[]): GroupSummaryRecord;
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
  progress_pct REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT,
  color TEXT,
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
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

function numOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function strOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

/** True when a stored annotation payload carries a deleted_at tombstone. */
function isTombstone(payloadJson: string): boolean {
  try {
    const parsed = JSON.parse(payloadJson) as { deleted_at?: unknown };
    return Boolean(parsed.deleted_at);
  } catch {
    return false;
  }
}

export function createServerRepository(
  dbPath: string = path.resolve(process.cwd(), 'server/marge-server.db')
): ServerRepository {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SERVER_SCHEMA_SQL);

  // Migration: progress_pct was added after the first release. CREATE TABLE above
  // already includes it for new DBs; this covers existing DBs.
  const progressCols = db.prepare('PRAGMA table_info(reading_progress_snapshots)').all() as Array<{
    name: string;
  }>;
  if (!progressCols.some((c) => c.name === 'progress_pct')) {
    db.exec('ALTER TABLE reading_progress_snapshots ADD COLUMN progress_pct REAL');
  }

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
  const stmtListAnnotationsSince = db.prepare(`
    SELECT author_id, payload_json
    FROM synced_annotations
    WHERE group_id = ? AND created_at > ?
  `);
  const stmtAuthorStats = db.prepare(`
    SELECT author_id, MIN(created_at) AS first_at, MAX(created_at) AS last_at
    FROM synced_annotations
    WHERE group_id = ?
    GROUP BY author_id
  `);
  const stmtUpsertProgress = db.prepare(`
    INSERT INTO reading_progress_snapshots (
      group_id, user_id, high_water_block, total_blocks, progress_pct, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      high_water_block = MAX(reading_progress_snapshots.high_water_block, excluded.high_water_block),
      total_blocks = excluded.total_blocks,
      progress_pct = CASE
        WHEN excluded.progress_pct IS NULL THEN reading_progress_snapshots.progress_pct
        WHEN reading_progress_snapshots.progress_pct IS NULL THEN excluded.progress_pct
        ELSE MAX(reading_progress_snapshots.progress_pct, excluded.progress_pct)
      END,
      updated_at = excluded.updated_at
  `);
  const progressSelectSql = `
    SELECT p.group_id, p.user_id, p.high_water_block, p.total_blocks, p.progress_pct,
           p.updated_at, m.display_name, m.color
    FROM reading_progress_snapshots p
    LEFT JOIN group_members m ON m.group_id = p.group_id AND m.user_id = p.user_id
  `;
  const stmtListProgress = db.prepare(`
    ${progressSelectSql}
    WHERE p.group_id = ?
    ORDER BY p.high_water_block DESC, p.updated_at DESC
  `);
  const stmtGetProgress = db.prepare(`${progressSelectSql} WHERE p.group_id = ? AND p.user_id = ?`);
  const stmtUpsertMember = db.prepare(`
    INSERT INTO group_members (
      group_id, user_id, display_name, color, joined_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      display_name = COALESCE(excluded.display_name, group_members.display_name),
      color = COALESCE(excluded.color, group_members.color),
      last_seen_at = excluded.last_seen_at
  `);
  const stmtGetMember = db.prepare(
    'SELECT * FROM group_members WHERE group_id = ? AND user_id = ?'
  );
  const stmtListMembers = db.prepare(
    'SELECT * FROM group_members WHERE group_id = ?'
  );
  const stmtGetProgressFor = db.prepare(
    'SELECT user_id, high_water_block, total_blocks, progress_pct FROM reading_progress_snapshots WHERE group_id = ?'
  );

  function mapMemberRow(row: Record<string, unknown>): MemberRecord {
    return {
      group_id: String(row.group_id),
      user_id: String(row.user_id),
      display_name: strOrNull(row.display_name),
      color: strOrNull(row.color),
      joined_at: Number(row.joined_at),
      last_seen_at: Number(row.last_seen_at),
      progress_pct: null,
      high_water_block: null,
      total_blocks: null,
    };
  }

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

    upsertProgress(groupId, userId, highWaterBlock, totalBlocks, progressPct = null) {
      const updatedAt = Date.now();
      stmtUpsertProgress.run(groupId, userId, highWaterBlock, totalBlocks, progressPct, updatedAt);
      const row = stmtGetProgress.get(groupId, userId) as Record<string, unknown> | undefined;
      return {
        group_id: groupId,
        user_id: userId,
        high_water_block: row ? Number(row.high_water_block) : highWaterBlock,
        total_blocks: row ? Number(row.total_blocks) : totalBlocks,
        progress_pct: row ? numOrNull(row.progress_pct) : progressPct,
        updated_at: updatedAt,
        display_name: row ? strOrNull(row.display_name) : null,
        color: row ? strOrNull(row.color) : null,
      };
    },

    listProgress(groupId) {
      const rows = stmtListProgress.all(groupId) as Record<string, unknown>[];
      return rows.map((row) => ({
        group_id: String(row.group_id),
        user_id: String(row.user_id),
        high_water_block: Number(row.high_water_block),
        total_blocks: Number(row.total_blocks),
        progress_pct: numOrNull(row.progress_pct),
        updated_at: Number(row.updated_at),
        display_name: strOrNull(row.display_name),
        color: strOrNull(row.color),
      }));
    },

    upsertMember(groupId, userId, input = {}) {
      const now = Date.now();
      stmtUpsertMember.run(
        groupId,
        userId,
        input.display_name ?? null,
        input.color ?? null,
        now,
        now
      );
      const row = stmtGetMember.get(groupId, userId) as Record<string, unknown>;
      return mapMemberRow(row);
    },

    listMembers(groupId) {
      const members = new Map<string, MemberRecord>();
      for (const row of stmtListMembers.all(groupId) as Record<string, unknown>[]) {
        const m = mapMemberRow(row);
        members.set(m.user_id, m);
      }

      // Authors of annotations who never registered a member row still count as members.
      for (const row of stmtAuthorStats.all(groupId) as Record<string, unknown>[]) {
        const userId = String(row.author_id);
        if (members.has(userId)) continue;
        members.set(userId, {
          group_id: groupId,
          user_id: userId,
          display_name: null,
          color: null,
          joined_at: Number(row.first_at),
          last_seen_at: Number(row.last_at),
          progress_pct: null,
          high_water_block: null,
          total_blocks: null,
        });
      }

      for (const row of stmtGetProgressFor.all(groupId) as Record<string, unknown>[]) {
        const m = members.get(String(row.user_id));
        if (!m) continue;
        m.high_water_block = Number(row.high_water_block);
        m.total_blocks = Number(row.total_blocks);
        m.progress_pct = numOrNull(row.progress_pct);
      }

      return [...members.values()].sort(
        (a, b) => b.last_seen_at - a.last_seen_at || a.user_id.localeCompare(b.user_id)
      );
    },

    summarizeGroup(groupId, since, excludeAuthors = []) {
      const members = this.listMembers(groupId);
      const excluded = new Set(excludeAuthors);
      const newRows = stmtListAnnotationsSince.all(groupId, since) as Record<string, unknown>[];
      const newAnnotationCount = newRows.filter(
        (row) =>
          !excluded.has(String(row.author_id)) && !isTombstone(String(row.payload_json))
      ).length;
      return {
        member_count: members.length,
        members: members.slice(0, 5).map((m) => ({
          user_id: m.user_id,
          display_name: m.display_name,
          color: m.color,
          progress_pct: m.progress_pct,
        })),
        new_annotation_count: newAnnotationCount,
      };
    },

    close() {
      db.close();
    },
  };
}
