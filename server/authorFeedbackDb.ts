/**
 * Author Feedback Loop persistence (server-side).
 *
 * Additive tables + repository methods for anchored passage prompts,
 * private prompt responses, grounded revision digests, and per-reader
 * feedback status with history. Table DDL lives in db.ts
 * (SERVER_SCHEMA_SQL); `createAuthorFeedbackMethods` is spread into the
 * ServerRepository object in db.ts so the existing repo export shape
 * keeps working. Domain validation/policy/grounding stays in
 * src/core/authorFeedback and is applied by the route layer in
 * index.ts; this module only stores and returns rows.
 */
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  DigestCounts,
  DigestSection,
  FeedbackStatusTransition,
  PassagePrompt,
  PromptResponse,
  PromptResponseType,
  PromptStatus,
  ReaderFeedbackStatus,
  RevisionDigest,
} from '../src/core/authorFeedback';

/* ------------------------------------------------------------------ */
/* Records (snake_case, matching the rest of server/db.ts)            */
/* ------------------------------------------------------------------ */

export interface PassagePromptRecord {
  id: string;
  group_id: string;
  revision_id: string;
  previous_revision_id: string | null;
  source_prompt_id: string | null;
  block_index: number;
  start_offset: number;
  end_offset: number;
  exact: string;
  prefix: string;
  suffix: string;
  question: string;
  response_type: PromptResponseType;
  options: string[] | null;
  rating_min: number | null;
  rating_max: number | null;
  required: boolean;
  status: PromptStatus;
  created_by: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  migration_reason: string | null;
}

export interface CreatePassagePromptInput {
  id: string;
  group_id: string;
  revision_id: string;
  block_index: number;
  start_offset: number;
  end_offset: number;
  exact: string;
  prefix?: string;
  suffix?: string;
  question: string;
  response_type: PromptResponseType;
  options?: string[] | null;
  rating_min?: number | null;
  rating_max?: number | null;
  required?: boolean;
  created_by: string;
  now?: number;
}

export interface PassagePromptPatch {
  question?: string;
  required?: boolean;
  status?: PromptStatus;
  options?: string[] | null;
  rating_min?: number | null;
  rating_max?: number | null;
  response_type?: PromptResponseType;
  anchor?: {
    revision_id: string;
    previous_revision_id: string | null;
    block_index: number;
    start_offset: number;
    end_offset: number;
    exact: string;
    prefix: string;
    suffix: string;
    status: PromptStatus;
    migration_reason: string | null;
  };
  now?: number;
}

export interface PromptResponseRecord {
  id: string;
  prompt_id: string;
  group_id: string;
  reader_id: string;
  revision_id: string;
  value: unknown;
  created_at: number;
  updated_at: number;
}

export interface RevisionDigestRecord {
  id: string;
  group_id: string;
  revision_id: string;
  previous_revision_id: string | null;
  status: 'draft' | 'published' | 'stale';
  sections: Record<DigestSection, RevisionDigest['sections'][DigestSection][number][]>;
  counts: DigestCounts;
  sources: {
    diff_hunks?: unknown[];
    retests?: unknown[];
    old_text?: string;
    new_text?: string;
    triage_note_ids?: string[];
    prompt_ids?: string[];
    feedback_ids?: string[];
  };
  created_by: string;
  created_at: number;
  updated_at: number;
  published_at: number | null;
  published_by: string | null;
  stale_at: number | null;
  stale_for_revision_id: string | null;
}

export type FeedbackTargetKind = 'prompt_response' | 'triage_note' | 'retest';

export interface ReaderFeedbackStatusRecord {
  id: string;
  group_id: string;
  reader_id: string;
  revision_id: string;
  target_kind: FeedbackTargetKind;
  target_id: string;
  prompt_id: string | null;
  response_id: string | null;
  note_id: string | null;
  status: ReaderFeedbackStatus;
  history: FeedbackStatusTransition[];
  created_at: number;
  updated_at: number;
}

/* ------------------------------------------------------------------ */
/* Serializers                                                         */
/* ------------------------------------------------------------------ */

export function passagePromptToCore(record: PassagePromptRecord): PassagePrompt {
  return {
    id: record.id,
    groupId: record.group_id,
    revisionId: record.revision_id,
    anchor: {
      blockIndex: record.block_index,
      start: record.start_offset,
      end: record.end_offset,
      exact: record.exact,
      prefix: record.prefix,
      suffix: record.suffix,
    },
    question: record.question,
    responseType: record.response_type,
    ...(record.options ? { options: record.options } : {}),
    ...(record.rating_min != null ? { ratingMin: record.rating_min } : {}),
    ...(record.rating_max != null ? { ratingMax: record.rating_max } : {}),
    required: record.required,
    status: record.status,
    createdById: record.created_by,
  };
}

export function promptResponseToCore(record: PromptResponseRecord): PromptResponse {
  return {
    id: record.id,
    promptId: record.prompt_id,
    groupId: record.group_id,
    readerId: record.reader_id,
    revisionId: record.revision_id,
    value: record.value as PromptResponse['value'],
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

export function passagePromptToApi(record: PassagePromptRecord): Record<string, unknown> {
  return {
    id: record.id,
    group_id: record.group_id,
    revision_id: record.revision_id,
    previous_revision_id: record.previous_revision_id,
    source_prompt_id: record.source_prompt_id,
    anchor: {
      block_index: record.block_index,
      start_offset: record.start_offset,
      end_offset: record.end_offset,
      exact: record.exact,
      prefix: record.prefix,
      suffix: record.suffix,
    },
    question: record.question,
    response_type: record.response_type,
    options: record.options,
    rating_min: record.rating_min,
    rating_max: record.rating_max,
    required: record.required,
    status: record.status,
    created_by: record.created_by,
    created_at: record.created_at,
    updated_at: record.updated_at,
    closed_at: record.closed_at,
    migration_reason: record.migration_reason,
  };
}

export function promptResponseToApi(record: PromptResponseRecord): Record<string, unknown> {
  return {
    id: record.id,
    prompt_id: record.prompt_id,
    group_id: record.group_id,
    reader_id: record.reader_id,
    revision_id: record.revision_id,
    value: record.value,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

export function revisionDigestToCore(record: RevisionDigestRecord): RevisionDigest {
  return {
    id: record.id,
    groupId: record.group_id,
    revisionId: record.revision_id,
    previousRevisionId: record.previous_revision_id,
    status: record.status,
    sections: record.sections,
    counts: record.counts,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
    ...(record.published_at != null ? { publishedAt: record.published_at } : {}),
    ...(record.stale_for_revision_id ? { staleForRevisionId: record.stale_for_revision_id } : {}),
  };
}

export function revisionDigestToApi(record: RevisionDigestRecord): Record<string, unknown> {
  return {
    id: record.id,
    group_id: record.group_id,
    revision_id: record.revision_id,
    previous_revision_id: record.previous_revision_id,
    status: record.status,
    sections: record.sections,
    counts: record.counts,
    created_by: record.created_by,
    created_at: record.created_at,
    updated_at: record.updated_at,
    published_at: record.published_at,
    published_by: record.published_by,
    stale_at: record.stale_at,
    stale_for_revision_id: record.stale_for_revision_id,
  };
}

export function feedbackStatusToApi(record: ReaderFeedbackStatusRecord): Record<string, unknown> {
  return {
    id: record.id,
    group_id: record.group_id,
    reader_id: record.reader_id,
    revision_id: record.revision_id,
    target_kind: record.target_kind,
    target_id: record.target_id,
    prompt_id: record.prompt_id,
    response_id: record.response_id,
    note_id: record.note_id,
    status: record.status,
    history: record.history.map((h) => ({
      from: h.from,
      to: h.to,
      actor_id: h.actorId,
      at: h.at,
      ...(h.note !== undefined ? { note: h.note } : {}),
    })),
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

/* ------------------------------------------------------------------ */
/* Repository methods                                                  */
/* ------------------------------------------------------------------ */

function strOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}
function numOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (raw == null) return null;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

function mapPromptRow(row: Record<string, unknown>): PassagePromptRecord {
  return {
    id: String(row.id),
    group_id: String(row.group_id),
    revision_id: String(row.revision_id),
    previous_revision_id: strOrNull(row.previous_revision_id),
    source_prompt_id: strOrNull(row.source_prompt_id),
    block_index: Number(row.block_index),
    start_offset: Number(row.start_offset),
    end_offset: Number(row.end_offset),
    exact: String(row.exact),
    prefix: String(row.prefix ?? ''),
    suffix: String(row.suffix ?? ''),
    question: String(row.question),
    response_type: String(row.response_type) as PromptResponseType,
    options: parseJsonOrNull<string[]>(row.options_json),
    rating_min: numOrNull(row.rating_min),
    rating_max: numOrNull(row.rating_max),
    required: Number(row.required ?? 0) === 1,
    status: String(row.status) as PromptStatus,
    created_by: String(row.created_by),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    closed_at: numOrNull(row.closed_at),
    migration_reason: strOrNull(row.migration_reason),
  };
}

function mapResponseRow(row: Record<string, unknown>): PromptResponseRecord {
  return {
    id: String(row.id),
    prompt_id: String(row.prompt_id),
    group_id: String(row.group_id),
    reader_id: String(row.reader_id),
    revision_id: String(row.revision_id),
    value: parseJsonOrNull(row.value_json),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function mapDigestRow(row: Record<string, unknown>): RevisionDigestRecord {
  const content = parseJsonOrNull<{
    sections: RevisionDigestRecord['sections'];
    counts: DigestCounts;
  }>(row.content_json) ?? {
    sections: { what_changed: [], what_we_heard: [], still_open: [] },
    counts: { what_changed: 0, what_we_heard: 0, still_open: 0, total: 0 },
  };
  const sources = parseJsonOrNull<RevisionDigestRecord['sources']>(row.sources_json) ?? {};
  return {
    id: String(row.id),
    group_id: String(row.group_id),
    revision_id: String(row.revision_id),
    previous_revision_id: strOrNull(row.previous_revision_id),
    status: String(row.status) as RevisionDigestRecord['status'],
    sections: content.sections,
    counts: content.counts,
    sources,
    created_by: String(row.created_by),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    published_at: numOrNull(row.published_at),
    published_by: strOrNull(row.published_by),
    stale_at: numOrNull(row.stale_at),
    stale_for_revision_id: strOrNull(row.stale_for_revision_id),
  };
}

export function createAuthorFeedbackMethods(db: DatabaseSync) {
  const stmtCreatePrompt = db.prepare(
    `INSERT INTO passage_prompts (
       id, group_id, revision_id, block_index, start_offset, end_offset, exact, prefix, suffix,
       question, response_type, options_json, rating_min, rating_max, required, status,
       created_by, created_at, updated_at, closed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL)`
  );
  const stmtGetPrompt =
    db.prepare('SELECT * FROM passage_prompts WHERE group_id = ? AND id = ?');
  const stmtDeletePrompt = db.prepare(
    'DELETE FROM passage_prompts WHERE group_id = ? AND id = ?'
  );
  const stmtDeletePromptResponses = db.prepare(
    'DELETE FROM prompt_responses WHERE group_id = ? AND prompt_id = ?'
  );
  const stmtDeleteFeedbackForPrompt = db.prepare(
    'DELETE FROM reader_feedback_status WHERE group_id = ? AND prompt_id = ?'
  );

  const stmtUpsertResponse = db.prepare(
    `INSERT INTO prompt_responses (id, prompt_id, group_id, reader_id, revision_id, value_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(prompt_id, reader_id, revision_id) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`
  );

  const stmtCreateDigest = db.prepare(
    `INSERT INTO revision_digests (
       id, group_id, revision_id, previous_revision_id, status, content_json, sources_json,
       created_by, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`
  );

  const stmtCreateFeedback = db.prepare(
    `INSERT INTO reader_feedback_status (
       id, group_id, reader_id, revision_id, target_kind, target_id, prompt_id, response_id, note_id,
       status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const stmtInsertHistory = db.prepare(
    `INSERT INTO reader_feedback_history (record_id, group_id, from_status, to_status, actor_id, note, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

  function getPromptRow(groupId: string, promptId: string): PassagePromptRecord | null {
    const row = stmtGetPrompt.get(groupId, promptId) as Record<string, unknown> | undefined;
    return row ? mapPromptRow(row) : null;
  }

  function loadFeedbackHistory(recordIds: string[]): Map<string, FeedbackStatusTransition[]> {
    const byRecord = new Map<string, FeedbackStatusTransition[]>();
    if (recordIds.length === 0) return byRecord;
    const placeholders = recordIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT record_id, from_status, to_status, actor_id, note, at
         FROM reader_feedback_history WHERE record_id IN (${placeholders})
         ORDER BY id ASC`
      )
      .all(...recordIds) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const recordId = String(row.record_id);
      const list = byRecord.get(recordId) ?? [];
      list.push({
        from: (strOrNull(row.from_status) as ReaderFeedbackStatus | null) ?? null,
        to: String(row.to_status) as ReaderFeedbackStatus,
        actorId: String(row.actor_id),
        at: Number(row.at),
        ...(row.note != null ? { note: String(row.note) } : {}),
      });
      byRecord.set(recordId, list);
    }
    return byRecord;
  }

  function mapFeedbackRow(
    row: Record<string, unknown>,
    history: FeedbackStatusTransition[]
  ): ReaderFeedbackStatusRecord {
    return {
      id: String(row.id),
      group_id: String(row.group_id),
      reader_id: String(row.reader_id),
      revision_id: String(row.revision_id),
      target_kind: String(row.target_kind) as FeedbackTargetKind,
      target_id: String(row.target_id),
      prompt_id: strOrNull(row.prompt_id),
      response_id: strOrNull(row.response_id),
      note_id: strOrNull(row.note_id),
      status: String(row.status) as ReaderFeedbackStatus,
      history,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  function withHistory(rows: Array<Record<string, unknown>>): ReaderFeedbackStatusRecord[] {
    const byRecord = loadFeedbackHistory(rows.map((r) => String(r.id)));
    return rows.map((r) => mapFeedbackRow(r, byRecord.get(String(r.id)) ?? []));
  }

  function getFeedbackRowById(groupId: string, recordId: string): ReaderFeedbackStatusRecord | null {
    const rows = db
      .prepare('SELECT * FROM reader_feedback_status WHERE group_id = ? AND id = ?')
      .all(groupId, recordId) as Array<Record<string, unknown>>;
    return rows.length > 0 ? withHistory(rows)[0] : null;
  }

  const methods = {
    /* ---------------- passage prompts ---------------- */
    createPassagePrompt(input: CreatePassagePromptInput): PassagePromptRecord {
      const now = input.now ?? Date.now();
      stmtCreatePrompt.run(
        input.id,
        input.group_id,
        input.revision_id,
        Math.trunc(input.block_index),
        Math.trunc(input.start_offset),
        Math.trunc(input.end_offset),
        input.exact,
        input.prefix ?? '',
        input.suffix ?? '',
        input.question,
        input.response_type,
        input.options ? JSON.stringify(input.options) : null,
        input.rating_min ?? null,
        input.rating_max ?? null,
        input.required ? 1 : 0,
        input.created_by,
        now,
        now
      );
      const created = getPromptRow(input.group_id, input.id);
      if (!created) throw new Error('passage prompt insert failed');
      return created;
    },

    getPassagePrompt(groupId: string, promptId: string): PassagePromptRecord | null {
      return getPromptRow(groupId, promptId);
    },

    listPassagePrompts(groupId: string, revisionId?: string | null): PassagePromptRecord[] {
      const rows = (
        revisionId
          ? db
              .prepare(
                'SELECT * FROM passage_prompts WHERE group_id = ? AND revision_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId, revisionId)
          : db
              .prepare(
                'SELECT * FROM passage_prompts WHERE group_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId)
      ) as Array<Record<string, unknown>>;
      return rows.map(mapPromptRow);
    },

    updatePassagePrompt(
      groupId: string,
      promptId: string,
      patch: PassagePromptPatch
    ): PassagePromptRecord | null {
      const current = getPromptRow(groupId, promptId);
      if (!current) return null;
      const now = patch.now ?? Date.now();
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      if (patch.question !== undefined) { sets.push('question = ?'); values.push(patch.question); }
      if (patch.required !== undefined) { sets.push('required = ?'); values.push(patch.required ? 1 : 0); }
      if (patch.response_type !== undefined) { sets.push('response_type = ?'); values.push(patch.response_type); }
      if (patch.options !== undefined) { sets.push('options_json = ?'); values.push(patch.options ? JSON.stringify(patch.options) : null); }
      if (patch.rating_min !== undefined) { sets.push('rating_min = ?'); values.push(patch.rating_min); }
      if (patch.rating_max !== undefined) { sets.push('rating_max = ?'); values.push(patch.rating_max); }
      if (patch.status !== undefined) {
        sets.push('status = ?');
        values.push(patch.status);
        sets.push('closed_at = ?');
        values.push(patch.status === 'closed' ? now : null);
      }
      if (patch.anchor) {
        const a = patch.anchor;
        sets.push(
          'revision_id = ?', 'previous_revision_id = ?', 'source_prompt_id = ?',
          'block_index = ?', 'start_offset = ?', 'end_offset = ?', 'exact = ?', 'prefix = ?', 'suffix = ?',
          'status = ?', 'migration_reason = ?', 'closed_at = ?'
        );
        values.push(
          a.revision_id, a.previous_revision_id, promptId,
          Math.trunc(a.block_index), Math.trunc(a.start_offset), Math.trunc(a.end_offset),
          a.exact, a.prefix, a.suffix,
          a.status, a.migration_reason,
          a.status === 'closed' ? (current.closed_at ?? now) : null
        );
      }
      if (sets.length === 0) return current;
      sets.push('updated_at = ?');
      values.push(now);
      db.prepare(
        `UPDATE passage_prompts SET ${sets.join(', ')} WHERE group_id = ? AND id = ?`
      ).run(...values, groupId, promptId);
      return getPromptRow(groupId, promptId);
    },

    deletePassagePrompt(groupId: string, promptId: string): boolean {
      const existingResponseIds = db
        .prepare('SELECT id FROM prompt_responses WHERE group_id = ? AND prompt_id = ?')
        .all(groupId, promptId) as Array<{ id: unknown }>;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const r of existingResponseIds) {
          db.prepare(
            'DELETE FROM reader_feedback_history WHERE record_id IN (SELECT id FROM reader_feedback_status WHERE group_id = ? AND response_id = ?)'
          ).run(groupId, String(r.id));
        }
        stmtDeleteFeedbackForPrompt.run(groupId, promptId);
        stmtDeletePromptResponses.run(groupId, promptId);
        const info = stmtDeletePrompt.run(groupId, promptId);
        db.exec('COMMIT');
        return Number(info.changes ?? 0) > 0;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    /* ---------------- prompt responses ---------------- */
    upsertPromptResponse(input: {
      prompt_id: string;
      group_id: string;
      reader_id: string;
      revision_id: string;
      value: unknown;
      now?: number;
    }): { record: PromptResponseRecord; created: boolean } {
      const now = input.now ?? Date.now();
      const existing = methods.getPromptResponse(
        input.group_id, input.prompt_id, input.reader_id, input.revision_id
      );
      stmtUpsertResponse.run(
        existing?.id ?? crypto.randomUUID(),
        input.prompt_id,
        input.group_id,
        input.reader_id,
        input.revision_id,
        JSON.stringify(input.value),
        now,
        now
      );
      const record = methods.getPromptResponse(
        input.group_id, input.prompt_id, input.reader_id, input.revision_id
      );
      if (!record) throw new Error('prompt response upsert failed');
      return { record, created: existing == null };
    },

    getPromptResponse(
      groupId: string,
      promptId: string,
      readerId: string,
      revisionId?: string | null
    ): PromptResponseRecord | null {
      const row = revisionId
        ? (db
            .prepare(
              'SELECT * FROM prompt_responses WHERE group_id = ? AND prompt_id = ? AND reader_id = ? AND revision_id = ?'
            )
            .get(groupId, promptId, readerId, revisionId) as Record<string, unknown> | undefined)
        : (db
            .prepare(
              'SELECT * FROM prompt_responses WHERE group_id = ? AND prompt_id = ? AND reader_id = ? ORDER BY created_at DESC LIMIT 1'
            )
            .get(groupId, promptId, readerId) as Record<string, unknown> | undefined);
      return row ? mapResponseRow(row) : null;
    },

    getPromptResponseById(groupId: string, responseId: string): PromptResponseRecord | null {
      const row = db
        .prepare('SELECT * FROM prompt_responses WHERE group_id = ? AND id = ?')
        .get(groupId, responseId) as Record<string, unknown> | undefined;
      return row ? mapResponseRow(row) : null;
    },

    listPromptResponses(
      groupId: string,
      promptId: string,
      revisionId?: string | null
    ): PromptResponseRecord[] {
      const rows = (
        revisionId
          ? db
              .prepare(
                'SELECT * FROM prompt_responses WHERE group_id = ? AND prompt_id = ? AND revision_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId, promptId, revisionId)
          : db
              .prepare(
                'SELECT * FROM prompt_responses WHERE group_id = ? AND prompt_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId, promptId)
      ) as Array<Record<string, unknown>>;
      return rows.map(mapResponseRow);
    },

    deletePromptResponse(
      groupId: string,
      promptId: string,
      readerId: string,
      revisionId?: string | null
    ): boolean {
      const existing = methods.getPromptResponse(groupId, promptId, readerId, revisionId);
      if (!existing) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'DELETE FROM reader_feedback_history WHERE record_id IN (SELECT id FROM reader_feedback_status WHERE group_id = ? AND response_id = ?)'
        ).run(groupId, existing.id);
        db.prepare(
          'DELETE FROM reader_feedback_status WHERE group_id = ? AND response_id = ?'
        ).run(groupId, existing.id);
        const info = db
          .prepare(
            'DELETE FROM prompt_responses WHERE group_id = ? AND prompt_id = ? AND reader_id = ? AND revision_id = ?'
          )
          .run(groupId, promptId, readerId, existing.revision_id);
        db.exec('COMMIT');
        return Number(info.changes ?? 0) > 0;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    /* ---------------- revision digests ---------------- */
    createRevisionDigest(input: {
      id: string;
      group_id: string;
      revision_id: string;
      previous_revision_id?: string | null;
      sections: RevisionDigestRecord['sections'];
      counts: DigestCounts;
      sources?: RevisionDigestRecord['sources'];
      created_by: string;
      now?: number;
    }): RevisionDigestRecord {
      const now = input.now ?? Date.now();
      stmtCreateDigest.run(
        input.id,
        input.group_id,
        input.revision_id,
        input.previous_revision_id ?? null,
        JSON.stringify({ sections: input.sections, counts: input.counts }),
        JSON.stringify(input.sources ?? {}),
        input.created_by,
        now,
        now
      );
      const created = methods.getRevisionDigest(input.group_id, input.id);
      if (!created) throw new Error('revision digest insert failed');
      return created;
    },

    getRevisionDigest(groupId: string, digestId: string): RevisionDigestRecord | null {
      const row = db
        .prepare('SELECT * FROM revision_digests WHERE group_id = ? AND id = ?')
        .get(groupId, digestId) as Record<string, unknown> | undefined;
      return row ? mapDigestRow(row) : null;
    },

    listRevisionDigests(groupId: string, revisionId?: string | null): RevisionDigestRecord[] {
      const rows = (
        revisionId
          ? db
              .prepare(
                'SELECT * FROM revision_digests WHERE group_id = ? AND revision_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId, revisionId)
          : db
              .prepare(
                'SELECT * FROM revision_digests WHERE group_id = ? ORDER BY created_at ASC, id ASC'
              )
              .all(groupId)
      ) as Array<Record<string, unknown>>;
      return rows.map(mapDigestRow);
    },

    updateRevisionDigest(
      groupId: string,
      digestId: string,
      patch: {
        sections?: RevisionDigestRecord['sections'];
        counts?: DigestCounts;
        status?: RevisionDigestRecord['status'];
        published_at?: number | null;
        published_by?: string | null;
        stale_at?: number | null;
        stale_for_revision_id?: string | null;
        now?: number;
      }
    ): RevisionDigestRecord | null {
      const current = methods.getRevisionDigest(groupId, digestId);
      if (!current) return null;
      const now = patch.now ?? Date.now();
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      if (patch.sections !== undefined || patch.counts !== undefined) {
        sets.push('content_json = ?');
        values.push(
          JSON.stringify({
            sections: patch.sections ?? current.sections,
            counts: patch.counts ?? current.counts,
          })
        );
      }
      if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
      if (patch.published_at !== undefined) { sets.push('published_at = ?'); values.push(patch.published_at); }
      if (patch.published_by !== undefined) { sets.push('published_by = ?'); values.push(patch.published_by); }
      if (patch.stale_at !== undefined) { sets.push('stale_at = ?'); values.push(patch.stale_at); }
      if (patch.stale_for_revision_id !== undefined) {
        sets.push('stale_for_revision_id = ?');
        values.push(patch.stale_for_revision_id);
      }
      sets.push('updated_at = ?');
      values.push(now);
      db.prepare(
        `UPDATE revision_digests SET ${sets.join(', ')} WHERE group_id = ? AND id = ?`
      ).run(...values, groupId, digestId);
      return methods.getRevisionDigest(groupId, digestId);
    },

    markOlderDigestsStale(groupId: string, currentRevisionId: string, now?: number): number {
      const at = now ?? Date.now();
      const info = db
        .prepare(
          `UPDATE revision_digests
           SET status = 'stale', stale_at = ?, stale_for_revision_id = ?, updated_at = ?
           WHERE group_id = ? AND revision_id <> ? AND status <> 'stale'`
        )
        .run(at, currentRevisionId, at, groupId, currentRevisionId);
      return Number(info.changes ?? 0);
    },

    /* ---------------- reader feedback status ---------------- */
    createFeedbackStatusRecord(input: {
      id: string;
      group_id: string;
      reader_id: string;
      revision_id: string;
      target_kind: FeedbackTargetKind;
      target_id: string;
      prompt_id?: string | null;
      response_id?: string | null;
      note_id?: string | null;
      status?: ReaderFeedbackStatus;
      actor_id: string;
      now?: number;
    }): ReaderFeedbackStatusRecord {
      const now = input.now ?? Date.now();
      stmtCreateFeedback.run(
        input.id, input.group_id, input.reader_id, input.revision_id,
        input.target_kind, input.target_id,
        input.prompt_id ?? null, input.response_id ?? null, input.note_id ?? null,
        input.status ?? 'open', now, now
      );
      stmtInsertHistory.run(
        input.id, input.group_id, null, input.status ?? 'open', input.actor_id, null, now
      );
      const created = getFeedbackRowById(input.group_id, input.id);
      if (!created) throw new Error('feedback status insert failed');
      return created;
    },

    getFeedbackStatusByTarget(
      groupId: string,
      readerId: string,
      targetKind: FeedbackTargetKind,
      targetId: string
    ): ReaderFeedbackStatusRecord | null {
      const rows = db
        .prepare(
          'SELECT * FROM reader_feedback_status WHERE group_id = ? AND reader_id = ? AND target_kind = ? AND target_id = ?'
        )
        .all(groupId, readerId, targetKind, targetId) as Array<Record<string, unknown>>;
      return rows.length > 0 ? withHistory(rows)[0] : null;
    },

    getFeedbackStatusRecord(
      groupId: string,
      recordId: string
    ): ReaderFeedbackStatusRecord | null {
      return getFeedbackRowById(groupId, recordId);
    },

    listFeedbackStatusForReader(
      groupId: string,
      readerId: string
    ): ReaderFeedbackStatusRecord[] {
      const rows = db
        .prepare(
          'SELECT * FROM reader_feedback_status WHERE group_id = ? AND reader_id = ? ORDER BY created_at ASC, id ASC'
        )
        .all(groupId, readerId) as Array<Record<string, unknown>>;
      return withHistory(rows);
    },

    listFeedbackStatus(groupId: string): ReaderFeedbackStatusRecord[] {
      const rows = db
        .prepare(
          'SELECT * FROM reader_feedback_status WHERE group_id = ? ORDER BY created_at ASC, id ASC'
        )
        .all(groupId) as Array<Record<string, unknown>>;
      return withHistory(rows);
    },

    transitionFeedbackStatus(
      groupId: string,
      recordId: string,
      to: ReaderFeedbackStatus,
      actorId: string,
      note?: string | null,
      now?: number
    ): ReaderFeedbackStatusRecord | null {
      const current = getFeedbackRowById(groupId, recordId);
      if (!current) return null;
      const at = now ?? Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'UPDATE reader_feedback_status SET status = ?, updated_at = ? WHERE group_id = ? AND id = ?'
        ).run(to, at, groupId, recordId);
        stmtInsertHistory.run(recordId, groupId, current.status, to, actorId, note ?? null, at);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return getFeedbackRowById(groupId, recordId);
    },
  };
  return methods;
}

export type AuthorFeedbackRepositoryMethods = ReturnType<typeof createAuthorFeedbackMethods>;