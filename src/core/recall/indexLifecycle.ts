/**
 * Pure embedding-index lifecycle for recall: change planning, application,
 * health classification, and crash-safe generation staging.
 *
 * An index entry is derived deterministically from `(item, modelId,
 * vector-for-item)`, so incremental updates and a full rebuild from scratch
 * always converge to the same entry content. The law the tests pin is:
 *
 *   applyIndexOps(build(A), plan(build(A), B))  ≡  build(B)     (entries + modelId)
 *
 * Generation numbers are history-dependent metadata and are deliberately
 * excluded from that equality.
 *
 * Crash safety is expressed with staged generations: `beginStagedGeneration`
 * applies a plan to a private copy of the active index and leaves the active
 * index untouched. `commitStagedGeneration` swaps the staged copy in only
 * when the active generation still equals the generation the staging was
 * based on (optimistic concurrency — a concurrent commit in between makes
 * the staged generation stale and the commit is rejected, so the caller
 * replans). `abortStagedGeneration` simply returns the active index,
 * unchanged. A crash while staging therefore cannot corrupt the active
 * generation: the caller persists the staged index separately and commits
 * by swapping generations atomically in storage.
 *
 * Content hashes are non-cryptographic (four FNV-1a lanes over normalized
 * text). They detect *staleness* for re-embedding, they are not integrity
 * proofs; a hash collision would at worst skip one re-embedding.
 */

import { normalizeText } from '../textNormalize';
import { dedupeRecallItems, isVisibleRecallItem } from './rank';
import type { RecallItem, RecallVector } from './types';

/** Version of the index entry format. Bump when `RecallIndexEntry` changes shape. */
export const RECALL_INDEX_CONFIG = Object.freeze({
  version: 1,
});

/** One indexed item: its content hash, embedding model, and vector when embedded. */
export interface RecallIndexEntry {
  itemId: string;
  /** Model that produced `vector` (or that the entry is waiting to be embedded with). */
  modelId: string;
  /** Hash of normalized `text + note`; changes exactly when searchable content changes. */
  contentHash: string;
  hasVector: boolean;
  /** Vector dimension when `hasVector` is true. */
  dimension?: number;
  /** The embedding itself, copied on write; `null` while the entry awaits embedding. */
  vector: RecallVector | null;
}

/**
 * In-memory index snapshot. Treat instances as immutable: every function in
 * this module returns fresh snapshots and never mutates its inputs.
 * `entries` is a null-prototype record so any item id — including
 * `"__proto__"` — round-trips as an ordinary own property.
 */
export interface RecallIndex {
  generation: number;
  modelId: string;
  entries: Readonly<Record<string, RecallIndexEntry>>;
}

export type IndexUpdateOp =
  | { type: 'add'; entry: RecallIndexEntry }
  | { type: 'update'; entry: RecallIndexEntry; previousHash: string }
  | { type: 'delete'; itemId: string };

export interface IndexPlan {
  /** Model the planned entries belong to. */
  modelId: string;
  /** Generation of the index the plan was computed against. */
  baseGeneration: number;
  /**
   * Generation the index will have after applying this plan: `base + 1` when
   * the plan changes anything, otherwise unchanged (so committing an empty
   * plan is naturally idempotent).
   */
  generation: number;
  /** Ops sorted by `itemId` ascending; at most one op per item. */
  ops: IndexUpdateOp[];
  stats: { added: number; updated: number; deleted: number; unchanged: number };
}

export interface PlanIndexOptions {
  modelId: string;
  /**
   * The complete desired vector set for `nextItems`. Entries for items
   * without a matching vector are recorded with `hasVector: false`
   * (keyword-only, awaiting embedding). Vectors for other items or models
   * are ignored.
   */
  vectors?: readonly RecallVector[];
}

function fnv1a32Variant(payload: string, basis: number): number {
  let hash = basis >>> 0;
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // MurmurHash3-style finalizer so similar inputs spread across the lane.
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Deterministic content hash of an item's searchable text (normalized, so
 * case/whitespace/curly-quote-only edits do not trigger re-embedding).
 * Four 32-bit FNV-1a lanes rendered as 32 hex chars.
 */
export function computeRecallContentHash(text: string, note?: string): string {
  const payload = `${normalizeText(text)}\u0000${normalizeText(note ?? '')}`;
  const bases = [0x811c9dc5, 0x9e3779b9, 0x27d4eb2f, 0x165667b1];
  return bases.map((basis) => fnv1a32Variant(payload, basis).toString(16).padStart(8, '0')).join('');
}

function canonicalVectorByItem(
  vectors: readonly RecallVector[] | undefined,
  modelId: string,
): Map<string, RecallVector> {
  const byItem = new Map<string, RecallVector>();
  if (!vectors) return byItem;
  for (const vector of vectors) {
    if (vector.modelId !== modelId) continue;
    const current = byItem.get(vector.itemId);
    if (!current || vector.values.join(',') < current.values.join(',')) {
      byItem.set(vector.itemId, vector);
    }
  }
  return byItem;
}

function isUsableVector(vector: RecallVector | undefined): vector is RecallVector {
  return (
    vector !== undefined &&
    vector.values.length > 0 &&
    vector.values.every((value) => Number.isFinite(value))
  );
}

function buildEntry(
  item: RecallItem,
  modelId: string,
  vectorByItem: ReadonlyMap<string, RecallVector>,
): RecallIndexEntry {
  const candidate = vectorByItem.get(item.id);
  if (isUsableVector(candidate)) {
    return {
      itemId: item.id,
      modelId,
      contentHash: computeRecallContentHash(item.text, item.note),
      hasVector: true,
      dimension: candidate.values.length,
      vector: { itemId: candidate.itemId, modelId: candidate.modelId, values: [...candidate.values] },
    };
  }
  return {
    itemId: item.id,
    modelId,
    contentHash: computeRecallContentHash(item.text, item.note),
    hasVector: false,
    vector: null,
  };
}

/** The entries a full rebuild from `nextItems` would produce, keyed by item id. */
function expectedEntries(
  nextItems: readonly RecallItem[],
  options: PlanIndexOptions,
): Map<string, RecallIndexEntry> {
  const vectorByItem = canonicalVectorByItem(options.vectors, options.modelId);
  const expected = new Map<string, RecallIndexEntry>();
  for (const item of dedupeRecallItems(nextItems)) {
    if (!isVisibleRecallItem(item)) continue;
    if (item.text.trim() === '' && (item.note?.trim() ?? '') === '') continue;
    expected.set(item.id, buildEntry(item, options.modelId, vectorByItem));
  }
  return expected;
}

function cloneEntry(entry: RecallIndexEntry): RecallIndexEntry {
  return {
    ...entry,
    dimension: entry.dimension,
    vector: entry.vector
      ? { itemId: entry.vector.itemId, modelId: entry.vector.modelId, values: [...entry.vector.values] }
      : null,
  };
}

/**
 * Entry records are always null-prototype objects so hostile ids such as
 * `"__proto__"`, `"constructor"`, or `"toString"` are stored as ordinary own
 * properties instead of mutating (or being swallowed by) `Object.prototype`.
 */
function newEntriesRecord(): Record<string, RecallIndexEntry> {
  return Object.create(null) as Record<string, RecallIndexEntry>;
}

/** Own-property read that never falls through to prototype members. */
function getOwnEntry(
  entries: Readonly<Record<string, RecallIndexEntry>>,
  itemId: string,
): RecallIndexEntry | undefined {
  return Object.prototype.hasOwnProperty.call(entries, itemId) ? entries[itemId] : undefined;
}

/** Deep-copy an index (entries and vector arrays). */
export function cloneRecallIndex(index: RecallIndex): RecallIndex {
  const entries = newEntriesRecord();
  for (const [itemId, entry] of Object.entries(index.entries)) {
    entries[itemId] = cloneEntry(entry);
  }
  return { generation: index.generation, modelId: index.modelId, entries };
}

function entriesEqual(a: RecallIndexEntry, b: RecallIndexEntry): boolean {
  if (
    a.itemId !== b.itemId ||
    a.modelId !== b.modelId ||
    a.contentHash !== b.contentHash ||
    a.hasVector !== b.hasVector ||
    a.dimension !== b.dimension
  ) {
    return false;
  }
  const aVector = a.vector;
  const bVector = b.vector;
  if (aVector === null || bVector === null) return aVector === bVector;
  if (
    aVector.itemId !== bVector.itemId ||
    aVector.modelId !== bVector.modelId ||
    aVector.values.length !== bVector.values.length
  ) {
    return false;
  }
  return aVector.values.every((value, i) => value === bVector.values[i]);
}

/**
 * Plan the diff from `previous` (or `null` for a cold start) to the index
 * that `nextItems` + `options` describe. Deleted/tombstoned/hidden/blank
 * items drop out; a changed hash, a changed model, or a changed vector is an
 * `update`. Pure: neither input is mutated.
 */
export function planIndexUpdates(
  previous: RecallIndex | null,
  nextItems: readonly RecallItem[],
  options: PlanIndexOptions,
): IndexPlan {
  const expected = expectedEntries(nextItems, options);
  const previousEntries = previous?.entries ?? newEntriesRecord();
  const baseGeneration = previous?.generation ?? 0;
  const ops: IndexUpdateOp[] = [];
  let unchanged = 0;

  const allIds = new Set<string>([...Object.keys(previousEntries), ...expected.keys()]);
  for (const itemId of Array.from(allIds).sort()) {
    const nextEntry = expected.get(itemId);
    const previousEntry = getOwnEntry(previousEntries, itemId);
    if (nextEntry && !previousEntry) {
      ops.push({ type: 'add', entry: cloneEntry(nextEntry) });
    } else if (nextEntry && previousEntry) {
      if (entriesEqual(previousEntry, nextEntry)) {
        unchanged += 1;
      } else {
        ops.push({ type: 'update', entry: cloneEntry(nextEntry), previousHash: previousEntry.contentHash });
      }
    } else if (!nextEntry && previousEntry) {
      ops.push({ type: 'delete', itemId });
    }
  }

  const count = (type: IndexUpdateOp['type']) => ops.filter((op) => op.type === type).length;
  return {
    modelId: options.modelId,
    baseGeneration,
    generation: ops.length > 0 ? baseGeneration + 1 : baseGeneration,
    ops,
    stats: {
      added: count('add'),
      updated: count('update'),
      deleted: count('delete'),
      unchanged,
    },
  };
}

/**
 * Apply a plan to `index` (or an empty index for `null`), returning a new
 * snapshot. Inputs are never mutated. The plan must have been computed
 * against this index; applying it elsewhere is a caller error (use staged
 * generations to guard against that).
 */
export function applyIndexOps(index: RecallIndex | null, plan: IndexPlan): RecallIndex {
  const entries = newEntriesRecord();
  if (index) {
    for (const [itemId, entry] of Object.entries(index.entries)) {
      entries[itemId] = cloneEntry(entry);
    }
  }
  for (const op of plan.ops) {
    if (op.type === 'delete') {
      delete entries[op.itemId];
    } else {
      entries[op.entry.itemId] = cloneEntry(op.entry);
    }
  }
  return { generation: plan.generation, modelId: plan.modelId, entries };
}

/** Build an index from scratch for `nextItems` — the reference for incremental equality. */
export function buildRecallIndex(
  nextItems: readonly RecallItem[],
  options: PlanIndexOptions,
): RecallIndex {
  return applyIndexOps(null, planIndexUpdates(null, nextItems, options));
}

export type IndexHealthStatus =
  | 'missing-index'
  | 'healthy'
  | 'stale'
  | 'model-mismatch'
  | 'missing-vectors';

export type IndexHealthAction = 'rebuild' | 'incremental-update' | 'keyword-only-fallback' | 'none';

/**
 * Diagnosis of an index against the items it should cover. Precedence is
 * `model-mismatch` → `stale` → `missing-vectors`: a wrong-model index must be
 * rebuilt, a hash-drifted index needs an incremental plan, and an otherwise
 * current index without embeddings is immediately usable keyword-only while
 * embeddings are computed. Pass `modelId: ''` for a deliberately
 * keyword-only index (vector absence is then healthy, not a defect).
 */
export interface IndexHealthReport {
  status: IndexHealthStatus;
  generation: number;
  entryCount: number;
  expectedCount: number;
  /** Expected items absent from the index, sorted ascending. */
  missingIds: string[];
  /** Expected items whose content hash (or supplied vector) drifted, sorted ascending. */
  staleIds: string[];
  /** Indexed items no longer expected (deleted/hidden/blank upstream), sorted ascending. */
  orphanIds: string[];
  /** Indexed entries stamped with a different model than requested, sorted ascending. */
  modelMismatchIds: string[];
  /** True when every expected entry is present under the requested model with a vector. */
  hasUsableVectors: boolean;
  recommendedAction: IndexHealthAction;
}

/**
 * Classify `index` against `nextItems`. Id lists are sorted for determinism.
 * Pure and order-independent in its inputs. When `options.vectors` is
 * supplied (the complete desired set), vector drift also counts as stale;
 * when omitted, only content hash + model are assessed structurally.
 */
export function classifyIndexHealth(
  index: RecallIndex | null,
  nextItems: readonly RecallItem[],
  options: { modelId: string; vectors?: readonly RecallVector[] },
): IndexHealthReport {
  const expected = expectedEntries(nextItems, options);
  const expectedIds = Array.from(expected.keys()).sort();
  const base = {
    generation: index?.generation ?? 0,
    entryCount: index ? Object.keys(index.entries).length : 0,
    expectedCount: expected.size,
  };

  if (!index) {
    return {
      ...base,
      status: 'missing-index',
      missingIds: expectedIds,
      staleIds: [],
      orphanIds: [],
      modelMismatchIds: [],
      hasUsableVectors: false,
      recommendedAction: 'rebuild',
    };
  }

  const missingIds: string[] = [];
  const staleIds: string[] = [];
  const modelMismatchIds: string[] = [];
  // Vector drift is only assessed when the caller supplies the vector set;
  // omitting it means "structure (hash+model) only", so an embedded entry
  // is not stale merely because the expected entry was built vectorless.
  const assessVectors = options.vectors !== undefined;
  for (const itemId of expectedIds) {
    const entry = getOwnEntry(index.entries, itemId);
    if (!entry) {
      missingIds.push(itemId);
      continue;
    }
    if (entry.modelId !== options.modelId) modelMismatchIds.push(itemId);
    else if (
      entry.contentHash !== (expected.get(itemId) as RecallIndexEntry).contentHash ||
      (assessVectors && !entriesEqual(entry, expected.get(itemId) as RecallIndexEntry))
    ) {
      staleIds.push(itemId);
    }
  }
  // Entries under a foreign model that are not expected still force a rebuild.
  for (const [itemId, entry] of Object.entries(index.entries)) {
    if (entry.modelId !== options.modelId && !modelMismatchIds.includes(itemId)) {
      modelMismatchIds.push(itemId);
    }
  }
  modelMismatchIds.sort();
  const orphanIds = Object.keys(index.entries)
    .filter((itemId) => !expected.has(itemId))
    .sort();
  const indexModelMismatch = index.modelId !== options.modelId;

  const hasUsableVectors =
    options.modelId !== '' &&
    expected.size > 0 &&
    !indexModelMismatch &&
    expectedIds.every((itemId) => {
      const entry = getOwnEntry(index.entries, itemId);
      return entry !== undefined && entry.modelId === options.modelId && entry.hasVector;
    });

  if (indexModelMismatch || modelMismatchIds.length > 0) {
    return {
      ...base,
      status: 'model-mismatch',
      missingIds,
      staleIds,
      orphanIds,
      modelMismatchIds,
      hasUsableVectors: false,
      recommendedAction: 'rebuild',
    };
  }
  if (missingIds.length > 0 || staleIds.length > 0 || orphanIds.length > 0) {
    return {
      ...base,
      status: 'stale',
      missingIds,
      staleIds,
      orphanIds,
      modelMismatchIds,
      hasUsableVectors,
      recommendedAction: 'incremental-update',
    };
  }
  const missingVectorIds = expectedIds.filter((itemId) => !getOwnEntry(index.entries, itemId)?.hasVector);
  if (options.modelId !== '' && missingVectorIds.length > 0) {
    return {
      ...base,
      status: 'missing-vectors',
      missingIds,
      staleIds,
      orphanIds,
      modelMismatchIds,
      hasUsableVectors: false,
      recommendedAction: 'keyword-only-fallback',
    };
  }
  return {
    ...base,
    status: 'healthy',
    missingIds,
    staleIds,
    orphanIds,
    modelMismatchIds,
    hasUsableVectors:
      options.modelId === '' ? false : expected.size === 0 ? false : hasUsableVectors,
    recommendedAction: 'none',
  };
}

/** Convenience predicate: an index needs no rebuild or update and matches the request. */
export function isIndexHealthy(report: IndexHealthReport): boolean {
  return report.status === 'healthy';
}

/**
 * A generation under construction. `staging` is a private copy; `active` is
 * never touched until {@link commitStagedGeneration}.
 */
export interface StagedIndexGeneration {
  /** Generation of the active index the staging was based on. */
  baseGeneration: number;
  plan: IndexPlan;
  staging: RecallIndex;
}

/** Begin building the next generation in staging, leaving `active` untouched. */
export function beginStagedGeneration(
  active: RecallIndex | null,
  nextItems: readonly RecallItem[],
  options: PlanIndexOptions,
): StagedIndexGeneration {
  const plan = planIndexUpdates(active, nextItems, options);
  return {
    baseGeneration: active?.generation ?? 0,
    plan,
    staging: applyIndexOps(active, plan),
  };
}

export type CommitStagedResult =
  | { committed: true; index: RecallIndex }
  | { committed: false; reason: 'generation-conflict'; active: RecallIndex | null };

/**
 * Atomically (from the caller's perspective) replace `active` with the staged
 * generation, but only if `active` is still at the generation the staging
 * was based on. A mismatch means another writer committed meanwhile: the
 * staged generation is rejected untouched and the caller should replan
 * against the current active index. The committed index is a fresh copy, so
 * later mutation of the staged object cannot corrupt the active generation.
 */
export function commitStagedGeneration(
  active: RecallIndex | null,
  staged: StagedIndexGeneration,
): CommitStagedResult {
  const activeGeneration = active?.generation ?? 0;
  if (activeGeneration !== staged.baseGeneration) {
    return { committed: false, reason: 'generation-conflict', active };
  }
  return { committed: true, index: cloneRecallIndex(staged.staging) };
}

/**
 * Discard a staged generation (e.g. after a crash or a failed embedding
 * pass). Returns the active index by identity — observably untouched.
 */
export function abortStagedGeneration<T extends RecallIndex | null>(
  active: T,
  _staged: StagedIndexGeneration,
): T {
  void _staged;
  return active;
}