import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PBT_HEAVY_OPTIONS, logPbtConfigOnce } from '../test/pbt';
import {
  PERSONAL_GROUP_ID,
  type CommitReadingImportInput,
  type ReadingImportUndoConflict,
  type SaveAnnotationInput,
} from './rpcTypes';
import {
  buildSaveAnnotationSql,
  buildUpsertDocumentSql,
  buildUpsertResolvedAnchorSql,
  mapRowToImportedHighlight,
  SCHEMA_MIGRATION_SQL,
} from './storageSchema';
import {
  commitReadingImport,
  deleteReadingRecord,
  listImportBatches,
  listImportedHighlights,
  listImportSources,
  listReadingRecords,
  undoReadingImport,
  upsertImportedHighlight,
  upsertReadingRecord,
  type ReadingImportDb,
} from './readingImportStorage';

/**
 * Stateful model property for the reading-import engine, run against REAL
 * SQLite (node:sqlite + the shipped SCHEMA builders) with a small reference
 * model beside it.
 *
 * Generated scripts mix: commit (fresh batch), duplicate commit, re-import
 * under a new batch (same highlight ids, new tag), direct highlight edits
 * (which claim user_edited_fields), direct record edits, annotation edits
 * straight at the annotations table (the handler's saveAnnotation stamps),
 * unrelated annotation writes, record soft-deletes, undo, and undo-again.
 *
 * The model tracks, per row, field values plus a logical version bumped on
 * every successful write. Engine version stamps (updated_at|hlc) are opaque
 * random strings, so the model cannot predict them — but it predicts the
 * undo *behaviour* exactly: a row is restored/deleted iff its logical
 * version still equals the version the batch left behind, otherwise the
 * engine must report that row in `conflicts` and leave the later edit in
 * place. After every step the whole database (records, highlights via raw
 * rows AND via the list API, annotations, source, batches) is compared
 * against the model, and the in-app position/progress tables must be
 * byte-identical to their seeds — source progress never leaks into them.
 */

const BASE = 1_700_000_000_000;
const REC_IDS = ['rec-1', 'rec-2'] as const;
const DOC_OF: Record<string, string> = { 'rec-1': 'doc-a', 'rec-2': 'doc-b' };
const HL_IDS = ['hl-1', 'hl-2', 'hl-3', 'hl-4', 'hl-5'] as const;
const RECORD_OF: Record<string, string> = {
  'hl-1': 'rec-1',
  'hl-2': 'rec-1',
  'hl-3': 'rec-1',
  'hl-4': 'rec-2',
  'hl-5': 'rec-2',
};
const PLACED = new Set(['hl-1', 'hl-4']);

interface MRecord {
  exists: boolean;
  title: string;
  linked: string | null;
  progress: number | null;
  deleted: boolean;
  sourceId: string | null;
  version: number;
}

interface MHighlight {
  exists: boolean;
  record_id: string;
  quote: string | null;
  note: string | null;
  color: string | null;
  materialized: string[];
  userEdited: string[];
  sourceId: string | null;
  version: number;
}

interface MAnnotation {
  exists: boolean;
  body: string | null;
  doc: string;
  version: number;
}

interface BatchRec {
  undone: boolean;
  hasSource: boolean;
  sourceBefore: { label: string | null; kind: string; version: number } | null;
  sourceAfterVersion: number;
  records: Array<{ id: string; before: MRecord | null; afterVersion: number }>;
  highlights: Array<{ id: string; before: MHighlight | null; afterVersion: number }>;
  annotations: Array<{ id: string; before: MAnnotation | null; afterVersion: number }>;
}

interface Model {
  records: Record<string, MRecord>;
  highlights: Record<string, MHighlight>;
  annotations: Record<string, MAnnotation>;
  source: { exists: boolean; label: string | null; kind: string; version: number };
  batches: Map<string, BatchRec>;
}

function blankRecord(): MRecord {
  return { exists: false, title: '', linked: null, progress: null, deleted: false, sourceId: null, version: 0 };
}

function blankHighlight(id: string): MHighlight {
  return {
    exists: false,
    record_id: RECORD_OF[id],
    quote: null,
    note: null,
    color: null,
    materialized: [],
    userEdited: [],
    sourceId: null,
    version: 0,
  };
}

function blankAnnotation(): MAnnotation {
  return { exists: false, body: null, doc: '', version: 0 };
}

function emptyModel(): Model {
  const records: Record<string, MRecord> = {};
  for (const id of REC_IDS) records[id] = blankRecord();
  const highlights: Record<string, MHighlight> = {};
  for (const id of HL_IDS) highlights[id] = blankHighlight(id);
  return {
    records,
    highlights,
    annotations: {},
    source: { exists: false, label: null, kind: '', version: 0 },
    batches: new Map(),
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function placedAlignment() {
  return {
    status: 'placed' as const,
    method: 'exact' as const,
    confidence: 1,
    segments: [
      { block_index: 0, start_offset: 0, end_offset: 5, text: 'hello', method: 'exact' as const, confidence: 1 },
    ],
  };
}

function makeProjection(id: string, docHash: string, body: string, tick: number): SaveAnnotationInput {
  return {
    id,
    doc_hash: docHash,
    group_id: PERSONAL_GROUP_ID,
    author_id: 'reader-1',
    type: 'highlight',
    highlight_color: 'amber',
    anchor: {
      source_cts_hash: docHash,
      block_index: 0,
      start_offset: 0,
      end_offset: 5,
      relative_progress: 0,
      exact: 'hello',
      prefix: '',
      suffix: '',
    },
    body_text: body,
    created_at: BASE,
    // Like the real UI's HLC source, every application ticks fresh stamps.
    updated_at: BASE + tick * 1000,
    hlc: `proj-${id}-t${tick}`,
  };
}

function batchPayload(
  batchIdx: number,
  tag: number,
  recMask: number,
  hlMask: number,
  tick: number
): CommitReadingImportInput {
  const recIds = REC_IDS.filter((_, i) => ((recMask >> i) & 1) === 1);
  const highlights: CommitReadingImportInput['imported_highlights'] = [];
  const projections: SaveAnnotationInput[] = [];
  HL_IDS.forEach((hid, i) => {
    if (((hlMask >> i) & 1) === 0) return;
    const rid = RECORD_OF[hid];
    if (!recIds.includes(rid as (typeof REC_IDS)[number])) return;
    const placed = PLACED.has(hid);
    highlights.push({
      id: hid,
      record_id: rid,
      dedupe_key: `dk-${hid}`,
      quote: `quote-${hid}-v${tag}`,
      note: `note-${hid}-v${tag}`,
      color: tag % 2 === 1 ? 'sky' : 'amber',
      alignment: placed
        ? placedAlignment()
        : { status: 'quote_only', method: 'none' as const, confidence: 0, segments: [] },
      materialized_annotation_ids: placed ? [`ann-${hid}`] : [],
    });
    if (placed) {
      projections.push(makeProjection(`ann-${hid}`, DOC_OF[rid], `annbody-${hid}-v${tag}`, tick));
    }
  });
  return {
    batch_id: `batch-${batchIdx}`,
    source: { id: 'src-1', kind: 'kindle-clippings', label: `source v${tag}` },
    reading_records: recIds.map((rid) => ({
      id: rid,
      title: `${rid} title v${tag}`,
      linked_doc_hash: DOC_OF[rid],
      source_progress: { progress: (tag + 1) / 10 },
      identifiers: { asin: `${rid}-asin` },
    })),
    imported_highlights: highlights,
    annotation_projections: projections,
  };
}

function applyCommitToModel(model: Model, payload: CommitReadingImportInput): void {
  const batch: BatchRec = {
    undone: false,
    hasSource: Boolean(payload.source),
    sourceBefore: null,
    sourceAfterVersion: -1,
    records: [],
    highlights: [],
    annotations: [],
  };
  if (payload.source) {
    batch.sourceBefore = model.source.exists
      ? { label: model.source.label, kind: model.source.kind, version: model.source.version }
      : null;
    model.source = {
      exists: true,
      label: payload.source.label ?? null,
      kind: payload.source.kind,
      version: model.source.version + 1,
    };
    batch.sourceAfterVersion = model.source.version;
  }
  for (const rec of payload.reading_records ?? []) {
    const cur = model.records[rec.id];
    const before = cur.exists ? clone(cur) : null;
    // Import mode preserves an existing title; only inserts take the payload's.
    const next: MRecord = {
      ...cur,
      exists: true,
      deleted: false,
      title: cur.exists ? cur.title : (rec.title ?? cur.title),
    };
    next.linked = rec.linked_doc_hash ?? next.linked;
    next.progress = rec.source_progress?.progress ?? next.progress;
    next.sourceId = 'src-1';
    next.version = cur.version + 1;
    model.records[rec.id] = next;
    batch.records.push({ id: rec.id, before, afterVersion: next.version });
  }
  for (const proj of payload.annotation_projections ?? []) {
    const cur = model.annotations[proj.id] ?? blankAnnotation();
    // Import mode never overwrites an existing annotation row (first writer wins).
    if (cur.exists) continue;
    const before = null;
    const next: MAnnotation = {
      exists: true,
      body: proj.body_text ?? null,
      doc: proj.doc_hash,
      version: cur.version + 1,
    };
    model.annotations[proj.id] = next;
    batch.annotations.push({ id: proj.id, before, afterVersion: next.version });
  }
  for (const hl of payload.imported_highlights ?? []) {
    const cur = model.highlights[hl.id];
    const before = cur.exists ? clone(cur) : null;
    const next: MHighlight = {
      ...cur,
      exists: true,
      record_id: hl.record_id,
      materialized: [...cur.materialized],
      userEdited: [...cur.userEdited],
    };
    if (!next.userEdited.includes('quote')) next.quote = hl.quote ?? next.quote;
    if (!next.userEdited.includes('note')) next.note = hl.note ?? next.note;
    if (!next.userEdited.includes('color')) next.color = hl.color ?? next.color;
    next.materialized = [...(hl.materialized_annotation_ids ?? [])];
    next.sourceId = 'src-1';
    next.version = cur.version + 1;
    model.highlights[hl.id] = next;
    batch.highlights.push({ id: hl.id, before, afterVersion: next.version });
  }
  model.batches.set(payload.batch_id, batch);
}

interface ExpectedUndo {
  conflicts: ReadingImportUndoConflict[];
  restoredAnnotations: number;
  restoredHighlights: number;
  restoredRecords: number;
  restoredSource: boolean;
}

function applyUndoToModel(model: Model, batchId: string): ExpectedUndo {
  const batch = model.batches.get(batchId)!;
  const conflicts: ReadingImportUndoConflict[] = [];
  let restoredAnnotations = 0;
  let restoredHighlights = 0;
  let restoredRecords = 0;
  let restoredSource = false;

  const disposition = new Map<string, 'delete' | 'restore' | 'skip'>();
  for (const entry of batch.highlights) {
    const cur = model.highlights[entry.id];
    if (entry.before == null) {
      disposition.set(entry.id, !cur.exists || cur.version === entry.afterVersion ? 'delete' : 'skip');
    } else {
      disposition.set(entry.id, cur.exists && cur.version === entry.afterVersion ? 'restore' : 'skip');
    }
  }

  type AnnDisp = 'delete' | 'restore' | 'skip' | 'gone';
  const annDisp = new Map<string, AnnDisp>();
  const annById = new Map(batch.annotations.map((e) => [e.id, e]));
  for (const entry of batch.annotations) {
    const cur = model.annotations[entry.id] ?? blankAnnotation();
    if (entry.before == null) {
      if (!cur.exists) annDisp.set(entry.id, 'gone');
      else if (cur.version !== entry.afterVersion) {
        annDisp.set(entry.id, 'skip');
        conflicts.push({ entity: 'annotation', id: entry.id, reason: 'modified_after_batch' });
      } else annDisp.set(entry.id, 'delete');
    } else if (!cur.exists) {
      annDisp.set(entry.id, 'skip');
      conflicts.push({ entity: 'annotation', id: entry.id, reason: 'deleted_after_batch' });
    } else if (cur.version !== entry.afterVersion) {
      annDisp.set(entry.id, 'skip');
      conflicts.push({ entity: 'annotation', id: entry.id, reason: 'modified_after_batch' });
    } else {
      annDisp.set(entry.id, 'restore');
    }
  }

  const protectedPrelim = new Set<string>();
  for (const hid of HL_IDS) {
    const h = model.highlights[hid];
    if (!h.exists) continue;
    const d = disposition.get(hid);
    if (d === 'skip' || d === undefined) {
      for (const ann of h.materialized) protectedPrelim.add(ann);
    }
  }

  const hlMarked = new Set<string>();
  for (const entry of batch.highlights) {
    if (disposition.get(entry.id) !== 'restore' || !entry.before) continue;
    const missing = entry.before.materialized.filter((annId) => {
      const annEntry = annById.get(annId);
      if (!annEntry) return !(model.annotations[annId]?.exists);
      const aDisp = annDisp.get(annId);
      if (annEntry.before == null) {
        return aDisp === 'gone' || (aDisp === 'delete' && !protectedPrelim.has(annId));
      }
      return aDisp === 'skip' && !(model.annotations[annId]?.exists);
    });
    if (missing.length > 0) {
      disposition.set(entry.id, 'skip');
      hlMarked.add(entry.id);
      conflicts.push({
        entity: 'imported_highlight',
        id: entry.id,
        reason: 'materialized_annotation_missing',
      });
    }
  }

  const protectedRefs = new Set<string>();
  const restoreRefs = new Set<string>();
  for (const hid of HL_IDS) {
    const h = model.highlights[hid];
    if (!h.exists) continue;
    const d = disposition.get(hid);
    if (d === 'skip' || d === undefined) {
      for (const ann of h.materialized) protectedRefs.add(ann);
    } else if (d === 'restore') {
      const entry = batch.highlights.find((e) => e.id === hid)!;
      for (const ann of entry.before!.materialized) restoreRefs.add(ann);
    }
  }
  for (const entry of batch.annotations) {
    const d = annDisp.get(entry.id);
    if (d === 'delete' && (protectedRefs.has(entry.id) || restoreRefs.has(entry.id))) {
      annDisp.set(entry.id, 'skip');
      conflicts.push({ entity: 'annotation', id: entry.id, reason: 'referenced_by_highlight' });
    } else if (d === 'restore' && protectedRefs.has(entry.id)) {
      annDisp.set(entry.id, 'skip');
      conflicts.push({ entity: 'annotation', id: entry.id, reason: 'referenced_by_highlight' });
    }
  }

  for (const entry of batch.annotations) {
    const d = annDisp.get(entry.id);
    const cur = model.annotations[entry.id] ?? blankAnnotation();
    if (d === 'delete') {
      if (!cur.exists) continue;
      model.annotations[entry.id] = { ...cur, exists: false };
      restoredAnnotations++;
    } else if (d === 'restore' && entry.before) {
      model.annotations[entry.id] = clone(entry.before);
      restoredAnnotations++;
    }
  }

  for (const entry of batch.highlights) {
    const d = disposition.get(entry.id);
    const cur = model.highlights[entry.id];
    if (entry.before == null) {
      if (d === 'delete') {
        if (!cur.exists) continue;
        model.highlights[entry.id] = { ...cur, exists: false };
        restoredHighlights++;
      } else if (d === 'skip' && cur.exists) {
        conflicts.push({ entity: 'imported_highlight', id: entry.id, reason: 'modified_after_batch' });
      }
    } else {
      if (d === 'restore') {
        model.highlights[entry.id] = clone(entry.before);
        restoredHighlights++;
      } else if (d === 'skip' && !hlMarked.has(entry.id)) {
        conflicts.push({
          entity: 'imported_highlight',
          id: entry.id,
          reason: cur.exists ? 'modified_after_batch' : 'deleted_after_batch',
        });
      }
    }
  }
  for (const entry of batch.records) {
    const cur = model.records[entry.id];
    if (entry.before == null) {
      if (!cur.exists) continue;
      if (cur.version !== entry.afterVersion) {
        conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'modified_after_batch' });
        continue;
      }
      const hasRemaining = HL_IDS.some(
        (hid) => model.highlights[hid].exists && model.highlights[hid].record_id === entry.id
      );
      if (hasRemaining) {
        conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'has_highlights_after_batch' });
        continue;
      }
      model.records[entry.id] = { ...cur, exists: false };
      restoredRecords++;
    } else {
      if (!cur.exists) {
        conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'deleted_after_batch' });
        continue;
      }
      if (cur.version !== entry.afterVersion) {
        conflicts.push({ entity: 'reading_record', id: entry.id, reason: 'modified_after_batch' });
        continue;
      }
      model.records[entry.id] = clone(entry.before);
      restoredRecords++;
    }
  }

  if (batch.hasSource) {
    const srcId = 'src-1';
    if (batch.sourceBefore == null) {
      if (model.source.exists) {
        if (model.source.version !== batch.sourceAfterVersion) {
          conflicts.push({ entity: 'import_source', id: srcId, reason: 'modified_after_batch' });
        } else {
          const referenced =
            REC_IDS.some((rid) => model.records[rid].exists && model.records[rid].sourceId === srcId) ||
            HL_IDS.some((hid) => model.highlights[hid].exists && model.highlights[hid].sourceId === srcId);
          if (referenced) {
            conflicts.push({ entity: 'import_source', id: srcId, reason: 'referenced_after_batch' });
          } else {
            model.source = { ...model.source, exists: false };
            restoredSource = true;
          }
        }
      }
    } else if (!model.source.exists) {
      conflicts.push({ entity: 'import_source', id: srcId, reason: 'deleted_after_batch' });
    } else if (model.source.version !== batch.sourceAfterVersion) {
      conflicts.push({ entity: 'import_source', id: srcId, reason: 'modified_after_batch' });
    } else {
      model.source = {
        exists: true,
        label: batch.sourceBefore.label,
        kind: batch.sourceBefore.kind,
        version: batch.sourceBefore.version, // restored row carries its pre-batch stamp; logical version follows
      };
      restoredSource = true;
    }
  }

  batch.undone = true;
  return { conflicts, restoredAnnotations, restoredHighlights, restoredRecords, restoredSource };
}

type Step =
  | { kind: 'commit'; batchIdx: number; tag: number; recMask: number; hlMask: number }
  | { kind: 'undo'; batchIdx: number }
  | { kind: 'editHighlight'; hid: string }
  | { kind: 'editRecord'; rid: string }
  | { kind: 'editAnnotation'; hid: string }
  | { kind: 'deleteRecord'; rid: string }
  | { kind: 'unrelated' };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc
    .record({
      batchIdx: fc.nat({ max: 3 }),
      tag: fc.nat({ max: 3 }),
      recMask: fc.nat({ max: 2 }),
      hlMask: fc.nat({ max: 31 }),
    })
    .map((s): Step => ({ kind: 'commit', ...s, recMask: s.recMask + 1 })),
  fc.record({ batchIdx: fc.nat({ max: 3 }) }).map((s): Step => ({ kind: 'undo', ...s })),
  fc.record({ hid: fc.constantFrom(...HL_IDS) }).map((s): Step => ({ kind: 'editHighlight', ...s })),
  fc.record({ rid: fc.constantFrom(...REC_IDS) }).map((s): Step => ({ kind: 'editRecord', ...s })),
  fc.record({ hid: fc.constantFrom(...HL_IDS) }).map((s): Step => ({ kind: 'editAnnotation', ...s })),
  fc.record({ rid: fc.constantFrom(...REC_IDS) }).map((s): Step => ({ kind: 'deleteRecord', ...s })),
  fc.constant({ kind: 'unrelated' } as Step)
);

function engineDb(db: DatabaseSync): ReadingImportDb {
  return {
    query: (sql, params = []) =>
      db.prepare(sql).all(...params) as unknown as Record<string, unknown>[],
    run: (sql, params = []) => {
      db.prepare(sql).run(...params);
    },
    transaction: (fn) => {
      db.exec('BEGIN');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

describe('reading-import engine — stateful model', () => {
  logPbtConfigOnce();

  it('random commit/edit/undo/delete sequences match the reference model', () => {
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 40 }), (steps) => {
        const db = new DatabaseSync(':memory:');
        try {
          db.exec(SCHEMA_MIGRATION_SQL);
          const engine = engineDb(db);
          for (const hash of ['doc-a', 'doc-b']) {
            const q = buildUpsertDocumentSql(
              { cts_hash: hash, title: `Doc ${hash}`, opfs_cts_path: `/d/${hash}.json`, total_blocks: 10, shingle_signature: [] },
              BASE
            );
            db.prepare(q.sql).run(...q.params);
          }
          db.prepare(
            'INSERT INTO reading_position (cts_hash, chapter_index, block_index, chapter_ratio, updated_at) VALUES (?, ?, ?, ?, ?)'
          ).run('doc-a', 1, 4, 0.25, BASE);
          db.prepare(
            'INSERT INTO reading_progress (cts_hash, high_water_block, high_water_offset, updated_at) VALUES (?, ?, ?, ?)'
          ).run('doc-a', 4, 12, BASE);
          const seedPositions = db.prepare('SELECT * FROM reading_position ORDER BY cts_hash').all();
          const seedProgress = db.prepare('SELECT * FROM reading_progress ORDER BY cts_hash').all();

          const model = emptyModel();

          const assertMatchesModel = (): void => {
            const recs = listReadingRecords(engine, { include_deleted: true });
            expect(recs.map((r) => r.id).sort()).toEqual(
              REC_IDS.filter((id) => model.records[id].exists).sort()
            );
            for (const r of recs) {
              const m = model.records[r.id];
              expect(r.title).toBe(m.title);
              expect(r.linked_doc_hash).toBe(m.linked);
              expect(r.source_progress?.progress ?? null).toBe(m.progress);
              expect(r.deleted_at != null).toBe(m.deleted);
              const mine = HL_IDS.filter(
                (h) => model.highlights[h].exists && model.highlights[h].record_id === r.id
              );
              expect(r.highlight_count).toBe(mine.length);
              expect(r.placed_highlight_count).toBe(
                mine.filter((h) => model.highlights[h].materialized.length > 0).length
              );
            }

            const hlRows = (
              db.prepare('SELECT * FROM imported_highlights').all() as Array<Record<string, unknown>>
            ).map(mapRowToImportedHighlight);
            expect(hlRows.map((h) => h.id).sort()).toEqual(
              HL_IDS.filter((h) => model.highlights[h].exists).sort()
            );
            for (const h of hlRows) {
              const m = model.highlights[h.id];
              expect(h.record_id).toBe(m.record_id);
              expect(h.quote).toBe(m.quote);
              expect(h.note).toBe(m.note);
              expect(h.color).toBe(m.color);
              expect(h.materialized_annotation_ids).toEqual(m.materialized);
              expect([...h.user_edited_fields].sort()).toEqual([...m.userEdited].sort());
            }
            // Dedupe uniqueness inside the raw table.
            expect(new Set(hlRows.map((h) => `${h.record_id}|${h.dedupe_key}`)).size).toBe(hlRows.length);

            // List API hides highlights of deleted/missing records.
            for (const rid of REC_IDS) {
              const api = listImportedHighlights(engine, rid);
              const m = model.records[rid];
              if (!m.exists || m.deleted) {
                expect(api).toEqual([]);
              } else {
                expect(api.map((h) => h.id).sort()).toEqual(
                  hlRows.filter((h) => h.record_id === rid).map((h) => h.id).sort()
                );
              }
            }

            const annRows = db
              .prepare('SELECT id, body_text, doc_hash FROM annotations ORDER BY id')
              .all() as Array<{ id: string; body_text: string | null; doc_hash: string }>;
            expect(annRows.map((a) => a.id)).toEqual(
              Object.keys(model.annotations)
                .filter((id) => model.annotations[id].exists)
                .sort()
            );
            for (const row of annRows) {
              expect(row.body_text).toBe(model.annotations[row.id].body);
              expect(row.doc_hash).toBe(model.annotations[row.id].doc);
            }
            const annSet = new Set(annRows.map((a) => a.id));
            for (const h of hlRows) {
              for (const annId of h.materialized_annotation_ids) {
                expect(annSet.has(annId)).toBe(true);
              }
            }

            const sources = listImportSources(engine);
            expect(sources.map((s) => s.id)).toEqual(model.source.exists ? ['src-1'] : []);
            if (model.source.exists && sources[0]) {
              expect(sources[0].label).toBe(model.source.label);
              expect(sources[0].kind).toBe(model.source.kind);
            }

            const batches = listImportBatches(engine);
            expect(batches.map((b) => b.id).sort()).toEqual([...model.batches.keys()].sort());
            for (const b of batches) {
              expect(b.undone_at != null).toBe(model.batches.get(b.id)!.undone);
              expect(b.has_undo_snapshot).toBe(true);
            }

            expect(db.prepare('SELECT * FROM reading_position ORDER BY cts_hash').all()).toEqual(seedPositions);
            expect(db.prepare('SELECT * FROM reading_progress ORDER BY cts_hash').all()).toEqual(seedProgress);
          };

          let tick = 0;
          steps.forEach((step, stepIndex) => {
            tick++;
            const now = BASE + tick * 1000;
            switch (step.kind) {
              case 'commit': {
                const payload = batchPayload(step.batchIdx, step.tag, step.recMask, step.hlMask, tick);
                const existing = model.batches.get(payload.batch_id);
                if (existing && !existing.undone) {
                  const result = commitReadingImport(engine, payload, now);
                  expect(result.duplicate).toBe(true);
                } else if (existing && existing.undone) {
                  expect(() => commitReadingImport(engine, payload, now)).toThrow(/already undone/);
                } else {
                  const recAfter = new Map<string, MRecord>();
                  for (const rid of REC_IDS) recAfter.set(rid, model.records[rid]);
                  for (const rec of payload.reading_records ?? []) {
                    recAfter.set(rec.id, { ...blankRecord(), exists: true, deleted: false });
                  }
                  const badRecord = (payload.imported_highlights ?? []).some((h) => {
                    const r = recAfter.get(h.record_id);
                    return !r?.exists || r.deleted;
                  });
                  if (badRecord) {
                    expect(() => commitReadingImport(engine, payload, now)).toThrow(/not found/);
                  } else {
                    const result = commitReadingImport(engine, payload, now);
                    expect(result.duplicate).toBe(false);
                    applyCommitToModel(model, payload);
                  }
                }
                break;
              }
              case 'undo': {
                const batchId = `batch-${step.batchIdx}`;
                const known = model.batches.get(batchId);
                if (!known) {
                  expect(() => undoReadingImport(engine, batchId, now)).toThrow(/Unknown import batch/);
                } else if (known.undone) {
                  const result = undoReadingImport(engine, batchId, now);
                  expect(result.already_undone).toBe(true);
                  expect(result.conflicts).toEqual([]);
                } else {
                  const expected = applyUndoToModel(model, batchId);
                  const result = undoReadingImport(engine, batchId, now);
                  const sortConflicts = (cs: ReadingImportUndoConflict[]) =>
                    [...cs]
                      .map((c) => `${c.entity}:${c.id}:${c.reason}`)
                      .sort();
                  expect(sortConflicts(result.conflicts)).toEqual(sortConflicts(expected.conflicts));
                  expect(result.restored_annotations).toBe(expected.restoredAnnotations);
                  expect(result.restored_imported_highlights).toBe(expected.restoredHighlights);
                  expect(result.restored_reading_records).toBe(expected.restoredRecords);
                  expect(result.restored_import_source).toBe(expected.restoredSource);
                  expect(result.already_undone).toBe(false);
                }
                break;
              }
              case 'editHighlight': {
                const cur = model.highlights[step.hid];
                if (!cur.exists) break; // conditional op: nothing to edit yet
                const rec = model.records[cur.record_id];
                const note = `reader-note-${tick}`;
                if (!rec.exists || rec.deleted) {
                  expect(() =>
                    upsertImportedHighlight(engine, { id: step.hid, record_id: cur.record_id, note }, now)
                  ).toThrow(/not found/);
                  break;
                }
                upsertImportedHighlight(
                  engine,
                  {
                    id: step.hid,
                    record_id: cur.record_id,
                    note,
                    user_edited_fields: ['note'],
                  },
                  now
                );
                cur.note = note;
                if (!cur.userEdited.includes('note')) cur.userEdited.push('note');
                cur.version++;
                break;
              }
              case 'editRecord': {
                const cur = model.records[step.rid];
                if (!cur.exists) break;
                const title = `${step.rid} edited ${tick}`;
                upsertReadingRecord(engine, { id: step.rid, title }, now);
                cur.title = title;
                cur.deleted = false;
                cur.version++;
                break;
              }
              case 'editAnnotation': {
                const annId = `ann-${step.hid}`;
                const cur = model.annotations[annId];
                if (!cur?.exists) break;
                const body = `edited-body-${tick}`;
                db.prepare('UPDATE annotations SET body_text = ?, updated_at = ?, hlc = ? WHERE id = ?').run(
                  body,
                  now,
                  `user-edit-${tick}`,
                  annId
                );
                cur.body = body;
                cur.version++;
                break;
              }
              case 'deleteRecord': {
                const cur = model.records[step.rid];
                const result = deleteReadingRecord(engine, step.rid, now);
                expect(result.deleted).toBe(cur.exists);
                if (cur.exists && !cur.deleted) {
                  cur.deleted = true;
                  cur.version++;
                }
                break;
              }
              case 'unrelated': {
                const id = `ann-x-${stepIndex}`;
                const annotation = makeProjection(id, 'doc-a', 'unrelated note', 0);
                const saveQ = buildSaveAnnotationSql(annotation);
                db.prepare(saveQ.sql).run(...saveQ.params);
                const anchorQ = buildUpsertResolvedAnchorSql(annotation);
                db.prepare(anchorQ.sql).run(...anchorQ.params);
                model.annotations[id] = { exists: true, body: 'unrelated note', doc: 'doc-a', version: 1 };
                break;
              }
            }
            assertMatchesModel();
          });
        } finally {
          db.close();
        }
      }),
      PBT_HEAVY_OPTIONS
    );
  });
});