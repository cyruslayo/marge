/**
 * Recall engine: orchestration between an embedding source and the pure
 * core/recall domain layer.
 *
 * - {@link buildRecallIndex} (this module's function; not the core one)
 *   incrementally maintains a `RecallIndex`: unchanged items reuse their
 *   stored vectors, only missing/stale texts are embedded (deduped, in
 *   batches), and a new generation is committed through the core staged-
 *   generation machinery only after every embedding succeeds. On failure
 *   or cancellation the previous index is returned by identity, untouched.
 * - {@link searchRecall} embeds the query and calls the core hybrid
 *   ranker; on any embedder problem it falls back to keyword-only ranking
 *   (identical to calling core `rankRecall` without vectors) and reports
 *   `usedVectors` / `fallbackReason` instead of throwing.
 * - {@link selectResurfaceForSlot} wraps core resurfacing selection and
 *   always pairs it with the generic, text-free push payload.
 *
 * Embedder contract: any object with `embedTexts(texts, options)`, any
 * object with `embed(texts, options)`, or a bare function of the same
 * shape. `EmbeddingClient` from `./embeddingClient` satisfies this
 * structurally. All timestamps are injected; nothing here reads a clock,
 * the network, or storage.
 */

import {
  beginStagedGeneration,
  classifyIndexHealth,
  commitStagedGeneration,
  computeRecallContentHash,
  type IndexHealthReport,
  type IndexPlan,
  type RecallIndex,
} from '../core/recall/indexLifecycle';
import {
  dedupeRecallItems,
  isVisibleRecallItem,
  rankRecall,
  type RecallRankWeights,
  type RecallSearchResult,
} from '../core/recall/rank';
import {
  buildResurfacePushPayload,
  isResurfaceEligible as coreIsResurfaceEligible,
  resolveResurfacePreferences,
  selectResurfaceItems,
  type ResurfaceHistory,
  type ResurfacePreferences,
  type ResurfacePushPayload,
} from '../core/recall/resurface';
import type { RecallItem, RecallItemKind, RecallVector } from '../core/recall/types';
import { normalizeText } from '../core/textNormalize';

export const DEFAULT_RECALL_EMBEDDING_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
export const DEFAULT_RECALL_INDEX_BATCH_SIZE = 32;
/** Maximum texts per embed request (matches the embedding worker's limit). */
export const MAX_RECALL_EMBED_BATCH_SIZE = 512;
/** Maximum characters per embedded text (matches the embedding worker's limit). */
export const MAX_RECALL_EMBED_TEXT_CHARS = 100_000;

export type RecallEmbeddingDevice = 'wasm' | 'webgpu' | 'auto';

/** Progress an embedder may report for a single call (structural, loose). */
export interface RecallEmbedderProgress {
  phase: string;
  percent?: number;
  status?: string;
  file?: string;
  [key: string]: unknown;
}

export interface RecallEmbedderOptions {
  modelId?: string;
  device?: RecallEmbeddingDevice;
  signal?: AbortSignal;
  onProgress?: (progress: RecallEmbedderProgress) => void;
}

/** The embedder shape the engine needs. `EmbeddingClient` satisfies this. */
export interface RecallEmbedder {
  embedTexts(
    texts: readonly string[],
    options?: RecallEmbedderOptions,
  ): Promise<readonly (readonly number[])[]>;
}

/** Embedder-like alternative: an `embed` method instead of `embedTexts`. */
export interface RecallEmbedderAlt {
  embed(
    texts: readonly string[],
    options?: RecallEmbedderOptions,
  ): Promise<readonly (readonly number[])[]>;
}

export type RecallEmbedderFn = (
  texts: readonly string[],
  options?: RecallEmbedderOptions,
) => Promise<readonly (readonly number[])[]>;

export type RecallEmbedderInput = RecallEmbedder | RecallEmbedderAlt | RecallEmbedderFn;

/** App-facing dependencies for {@link createRecallEngine} and the standalone functions. */
export interface RecallEngineDeps {
  embedder?: RecallEmbedderInput;
  modelId?: string;
  device?: RecallEmbeddingDevice;
  batchSize?: number;
  /** Injected clock: a fixed epoch-ms value or a function returning one. */
  now?: number | (() => number);
  onProgress?: (progress: RecallBuildProgress) => void;
}

export interface RecallBuildProgress {
  phase: 'planning' | 'embedding' | 'committing' | 'done' | 'failed';
  completedItems: number;
  totalItems: number;
  embeddedItems: number;
  reusedItems: number;
  completedTexts?: number;
  totalTexts?: number;
  batchIndex?: number;
  batchCount?: number;
  percent?: number;
}

export type RecallEngineErrorCode =
  | 'cancelled'
  | 'embedder-failed'
  | 'no-embedder'
  | 'invalid-vectors'
  | 'generation-conflict'
  | 'invalid-options';

export class RecallEngineError extends Error {
  readonly code: RecallEngineErrorCode;
  readonly cause?: unknown;
  constructor(code: RecallEngineErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'RecallEngineError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export interface BuildRecallIndexOptions {
  items: readonly RecallItem[];
  previousIndex?: RecallIndex | null;
  /** Defaults to {@link DEFAULT_RECALL_EMBEDDING_MODEL_ID}. `''` builds a keyword-only index. */
  modelId?: string;
  embedder?: RecallEmbedderInput;
  batchSize?: number;
  device?: RecallEmbeddingDevice;
  signal?: AbortSignal;
  onProgress?: (progress: RecallBuildProgress) => void;
}

export interface BuildRecallIndexSuccess {
  ok: true;
  index: RecallIndex;
  previousIndex: RecallIndex | null;
  modelId: string;
  health: IndexHealthReport;
  plan: IndexPlan;
  embeddedTextCount: number;
  embeddedItemCount: number;
  reusedItemCount: number;
  desiredItemCount: number;
}

export interface BuildRecallIndexFailure {
  ok: false;
  /** The previous index, by identity — observably untouched. */
  index: RecallIndex | null;
  previousIndex: RecallIndex | null;
  modelId: string;
  error: RecallEngineError;
}

export type BuildRecallIndexResult = BuildRecallIndexSuccess | BuildRecallIndexFailure;

export type SearchFallbackReason =
  | 'empty-query'
  | 'no-index'
  | 'model-mismatch'
  | 'missing-vectors'
  | 'no-embedder'
  | 'dimension-mismatch'
  | 'invalid-query-vector'
  | 'embedder-failed'
  | 'cancelled';

export interface SearchRecallOptions {
  query: string;
  items: readonly RecallItem[];
  index?: RecallIndex | null;
  modelId?: string;
  embedder?: RecallEmbedderInput;
  device?: RecallEmbeddingDevice;
  limit?: number;
  now?: number;
  weights?: RecallRankWeights;
  signal?: AbortSignal;
  onProgress?: (progress: RecallEmbedderProgress) => void;
}

export interface SearchRecallResult {
  results: RecallSearchResult[];
  usedVectors: boolean;
  fallbackReason?: SearchFallbackReason;
  modelId: string;
  queryVector: number[] | null;
}

export interface SelectResurfaceForSlotOptions {
  items?: readonly RecallItem[];
  candidates?: readonly RecallItem[];
  prefs: ResurfacePreferences;
  history?: ResurfaceHistory;
  now: number;
  slotId: string;
  seed?: number;
  limit?: number;
  currentUserId?: string;
}

export interface SelectResurfaceForSlotResult {
  items: RecallItem[];
  /** Generic, text-free notification payload (see core `buildResurfacePushPayload`). */
  payload: ResurfacePushPayload;
  slotId: string;
}

export interface ResurfaceEligibilityCheckOptions {
  now: number;
  prefs: ResurfacePreferences;
  history?: ResurfaceHistory;
  currentUserId?: string;
}

/**
 * A stored record an app layer may hand us (imported highlight, annotation
 * row, …). This mapping is deliberately shallow: snake_case aliases are
 * honoured and timestamps may be epoch-ms numbers or ISO strings. Richer
 * authoritative mapping (document linkage, offsets) stays with the
 * storage/UI layer that owns those records.
 */
export interface RecallAnnotationRecord {
  id?: string;
  kind?: string;
  text?: string;
  quote?: string;
  body?: string;
  note?: string;
  note_text?: string;
  bookId?: string;
  book_id?: string;
  bookTitle?: string;
  book_title?: string;
  chapter?: string;
  location?: string;
  createdAt?: number | string;
  created_at?: number | string;
  updatedAt?: number | string;
  updated_at?: number | string;
  ownerId?: string;
  owner_id?: string;
  visibility?: string;
  hidden?: boolean;
  deleted?: boolean;
  tombstoned?: boolean;
  companion?: boolean;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** The text embedded for an item: its text plus note (non-blank parts only). */
export function recallItemEmbedText(item: RecallItem): string {
  const parts = [item.text.trim(), item.note?.trim() ?? ''].filter((part) => part !== '');
  return parts.join('\n\n');
}

/** Clamp embed text to the worker's per-text character limit. */
export function truncateRecallEmbedText(text: string): string {
  return text.length > MAX_RECALL_EMBED_TEXT_CHARS
    ? text.slice(0, MAX_RECALL_EMBED_TEXT_CHARS)
    : text;
}

function isSearchable(item: RecallItem): boolean {
  return item.text.trim() !== '' || (item.note?.trim() ?? '') !== '';
}

/**
 * The items an index should cover: deduped by id, visible, and searchable.
 * Mirrors the core index builder's filtering exactly.
 */
export function desiredRecallItems(items: readonly RecallItem[]): RecallItem[] {
  return dedupeRecallItems(items).filter(
    (item) => isVisibleRecallItem(item) && isSearchable(item),
  );
}

function isUsableValues(values: readonly number[]): boolean {
  return values.length > 0 && values.every((value) => Number.isFinite(value));
}

/**
 * Cache-ready vectors from an index, in the `RecallVector[]` shape the core
 * ranker expects: copies, sorted by item id, restricted to usable vectors
 * of `modelId` (default: the index's own model).
 */
export function vectorsFromRecallIndex(
  index: RecallIndex | null | undefined,
  modelId?: string,
): RecallVector[] {
  if (!index) return [];
  const wanted = modelId ?? index.modelId;
  const vectors: RecallVector[] = [];
  for (const itemId of Object.keys(index.entries).sort()) {
    const entry = index.entries[itemId];
    if (!entry.hasVector || !entry.vector) continue;
    if (entry.modelId !== wanted || entry.vector.modelId !== wanted) continue;
    if (!isUsableValues(entry.vector.values)) continue;
    vectors.push({
      itemId: entry.vector.itemId,
      modelId: entry.vector.modelId,
      values: [...entry.vector.values],
    });
  }
  return vectors;
}

/** L2-normalize a copy; zero vectors stay zero. Caller guarantees finite input. */
function l2Normalize(values: readonly number[]): number[] {
  let normSq = 0;
  for (const value of values) normSq += value * value;
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) return [...values];
  return values.map((value) => value / norm);
}

function toNumberArray(value: unknown): number[] | null {
  if (Array.isArray(value) || value instanceof Float32Array) {
    const row = Array.from(value as ArrayLike<number>);
    return row.every((component) => typeof component === 'number' && Number.isFinite(component))
      ? row
      : null;
  }
  return null;
}

async function callEmbedder(
  embedder: RecallEmbedderInput,
  texts: readonly string[],
  options: RecallEmbedderOptions,
): Promise<readonly (readonly number[])[]> {
  if (typeof embedder === 'function') return embedder(texts, options);
  if (embedder && typeof embedder === 'object') {
    const candidate = embedder as Partial<RecallEmbedder> & Partial<RecallEmbedderAlt>;
    if (typeof candidate.embedTexts === 'function') {
      return candidate.embedTexts(texts, options);
    }
    if (typeof candidate.embed === 'function') return candidate.embed(texts, options);
  }
  throw new RecallEngineError(
    'no-embedder',
    'Embedder must be a function or an object with embedTexts(texts, options)',
  );
}

function sanitizeBatchSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return DEFAULT_RECALL_INDEX_BATCH_SIZE;
  }
  return Math.min(MAX_RECALL_EMBED_BATCH_SIZE, Math.floor(value));
}

function resolveNow(depsNow: RecallEngineDeps['now'], override?: number): number | undefined {
  if (override !== undefined) return override;
  if (typeof depsNow === 'function') return depsNow();
  return depsNow;
}

/**
 * Build or incrementally update the recall index.
 *
 * Only items whose content hash is missing/stale (or every item, when the
 * model changed) are embedded; identical embed texts are deduped across the
 * whole build and embedding runs in batches of `batchSize` unique texts.
 * The new generation is committed only once all embeddings validate, so a
 * failure/cancellation leaves `previousIndex` untouched (returned by
 * identity in the failure result) with no partial generation.
 */
export async function buildRecallIndex(
  options: BuildRecallIndexOptions,
): Promise<BuildRecallIndexResult> {
  const previousIndex = options.previousIndex ?? null;
  const modelId = options.modelId ?? DEFAULT_RECALL_EMBEDDING_MODEL_ID;

  const progress = (event: RecallBuildProgress): void => {
    try {
      options.onProgress?.(event);
    } catch {
      // Progress listeners must not break index building.
    }
  };

  const fail = (error: RecallEngineError, counts?: { embedded?: number; reused?: number }): BuildRecallIndexFailure => {
    progress({
      phase: 'failed',
      completedItems: 0,
      totalItems: 0,
      embeddedItems: counts?.embedded ?? 0,
      reusedItems: counts?.reused ?? 0,
    });
    return { ok: false, index: previousIndex, previousIndex, modelId, error };
  };

  try {
    if (!Array.isArray(options.items)) {
      return fail(new RecallEngineError('invalid-options', 'items must be an array'));
    }
    if (typeof modelId !== 'string') {
      return fail(new RecallEngineError('invalid-options', 'modelId must be a string'));
    }
    if (options.signal?.aborted) {
      return fail(
        new RecallEngineError('cancelled', 'Recall index build cancelled', options.signal.reason),
      );
    }

    const desired = desiredRecallItems(options.items);
    progress({
      phase: 'planning',
      completedItems: 0,
      totalItems: desired.length,
      embeddedItems: 0,
      reusedItems: 0,
    });

    // Reusable vectors from the previous index, pooled by content hash so
    // an unchanged item (or a new item with identical content) never
    // re-embeds. A model change empties the pool (full rebuild).
    const reusableByHash = new Map<string, number[]>();
    if (previousIndex && modelId !== '') {
      for (const itemId of Object.keys(previousIndex.entries).sort()) {
        const entry = previousIndex.entries[itemId];
        if (entry.modelId !== modelId || !entry.hasVector || !entry.vector) continue;
        if (entry.vector.modelId !== modelId) continue;
        if (!isUsableValues(entry.vector.values)) continue;
        if (!reusableByHash.has(entry.contentHash)) {
          reusableByHash.set(entry.contentHash, [...entry.vector.values]);
        }
      }
    }

    const vectorByItem = new Map<string, RecallVector>();
    let expectedDimension: number | null = null;
    const reusedItemIds = new Set<string>();
    interface ToEmbed {
      item: RecallItem;
      embedText: string;
    }
    const toEmbed: ToEmbed[] = [];

    for (const item of desired) {
      const hash = computeRecallContentHash(item.text, item.note);
      const reusable = reusableByHash.get(hash);
      if (reusable !== undefined) {
        if (expectedDimension === null) expectedDimension = reusable.length;
        if (reusable.length === expectedDimension) {
          vectorByItem.set(item.id, {
            itemId: item.id,
            modelId,
            values: [...reusable],
          });
          reusedItemIds.add(item.id);
          continue;
        }
        // Dimension-incoherent reused vector: fall through and re-embed.
      }
      toEmbed.push({ item, embedText: truncateRecallEmbedText(recallItemEmbedText(item)) });
    }

    const uniqueTexts: string[] = [];
    const itemsByText = new Map<string, ToEmbed[]>();
    for (const entry of toEmbed) {
      const group = itemsByText.get(entry.embedText);
      if (group) {
        group.push(entry);
      } else {
        itemsByText.set(entry.embedText, [entry]);
        uniqueTexts.push(entry.embedText);
      }
    }

    let embeddedItemCount = 0;
    if (modelId !== '' && uniqueTexts.length > 0) {
      if (!options.embedder) {
        return fail(
          new RecallEngineError(
            'no-embedder',
            'An embedder is required to embed missing or stale recall items',
          ),
          { reused: reusedItemIds.size },
        );
      }
      const batchSize = sanitizeBatchSize(options.batchSize);
      const batchCount = Math.ceil(uniqueTexts.length / batchSize);
      const embeddedByText = new Map<string, number[]>();
      let completedTexts = 0;

      for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
        if (options.signal?.aborted) {
          return fail(
            new RecallEngineError('cancelled', 'Recall index build cancelled', options.signal.reason),
            { embedded: embeddedItemCount, reused: reusedItemIds.size },
          );
        }
        const batchTexts = uniqueTexts.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);
        progress({
          phase: 'embedding',
          completedItems: reusedItemIds.size + embeddedItemCount,
          totalItems: desired.length,
          embeddedItems: embeddedItemCount,
          reusedItems: reusedItemIds.size,
          completedTexts,
          totalTexts: uniqueTexts.length,
          batchIndex,
          batchCount,
        });
        let raw: readonly (readonly number[])[];
        try {
          raw = await callEmbedder(options.embedder, batchTexts, {
            modelId,
            ...(options.device !== undefined ? { device: options.device } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            onProgress: (embedderProgress) => {
              progress({
                phase: 'embedding',
                completedItems: reusedItemIds.size + embeddedItemCount,
                totalItems: desired.length,
                embeddedItems: embeddedItemCount,
                reusedItems: reusedItemIds.size,
                completedTexts,
                totalTexts: uniqueTexts.length,
                batchIndex,
                batchCount,
                ...(typeof embedderProgress.percent === 'number'
                  ? { percent: embedderProgress.percent }
                  : {}),
              });
            },
          });
        } catch (err) {
          if (err instanceof RecallEngineError) {
            return fail(err, { embedded: embeddedItemCount, reused: reusedItemIds.size });
          }
          const cancelled =
            options.signal?.aborted === true || isAbortError(err);
          return fail(
            new RecallEngineError(
              cancelled ? 'cancelled' : 'embedder-failed',
              cancelled
                ? 'Recall index build cancelled'
                : `Embedding failed: ${errorText(err, 'unknown error')}`,
              err,
            ),
            { embedded: embeddedItemCount, reused: reusedItemIds.size },
          );
        }
        if (options.signal?.aborted) {
          return fail(
            new RecallEngineError('cancelled', 'Recall index build cancelled', options.signal.reason),
            { embedded: embeddedItemCount, reused: reusedItemIds.size },
          );
        }
        if (!Array.isArray(raw) || raw.length !== batchTexts.length) {
          return fail(
            new RecallEngineError(
              'invalid-vectors',
              `Embedder returned ${Array.isArray(raw) ? raw.length : 'a non-array'} vectors for ${batchTexts.length} texts`,
            ),
            { embedded: embeddedItemCount, reused: reusedItemIds.size },
          );
        }
        for (let i = 0; i < batchTexts.length; i++) {
          const row = toNumberArray(raw[i]);
          if (row === null || row.length === 0) {
            return fail(
              new RecallEngineError(
                'invalid-vectors',
                `Embedder returned an invalid vector for text ${i} of batch ${batchIndex}`,
              ),
              { embedded: embeddedItemCount, reused: reusedItemIds.size },
            );
          }
          if (expectedDimension === null) expectedDimension = row.length;
          if (row.length !== expectedDimension) {
            return fail(
              new RecallEngineError(
                'invalid-vectors',
                'Embedder returned vectors with inconsistent dimensions',
              ),
              { embedded: embeddedItemCount, reused: reusedItemIds.size },
            );
          }
          embeddedByText.set(batchTexts[i], l2Normalize(row));
        }
        completedTexts += batchTexts.length;
        for (const text of batchTexts) {
          embeddedItemCount += itemsByText.get(text)?.length ?? 0;
        }
      }

      for (const entry of toEmbed) {
        const values = embeddedByText.get(entry.embedText);
        if (!values) {
          return fail(
            new RecallEngineError('invalid-vectors', 'Missing embedding for a recall item'),
            { embedded: embeddedItemCount, reused: reusedItemIds.size },
          );
        }
        vectorByItem.set(entry.item.id, {
          itemId: entry.item.id,
          modelId,
          values: [...values],
        });
      }
    }

    const vectors = desired
      .filter((item) => vectorByItem.has(item.id))
      .map((item) => vectorByItem.get(item.id) as RecallVector);

    progress({
      phase: 'committing',
      completedItems: desired.length,
      totalItems: desired.length,
      embeddedItems: modelId === '' ? 0 : embeddedItemCount,
      reusedItems: reusedItemIds.size,
      completedTexts: uniqueTexts.length,
      totalTexts: uniqueTexts.length,
    });

    const staged = beginStagedGeneration(previousIndex, options.items, { modelId, vectors });
    const committed = commitStagedGeneration(previousIndex, staged);
    if (!committed.committed) {
      return fail(
        new RecallEngineError(
          'generation-conflict',
          'Recall index generation conflict; replan against the active index',
        ),
        { embedded: embeddedItemCount, reused: reusedItemIds.size },
      );
    }
    const index = committed.index;
    const health = classifyIndexHealth(index, options.items, { modelId, vectors });
    progress({
      phase: 'done',
      completedItems: desired.length,
      totalItems: desired.length,
      embeddedItems: modelId === '' ? 0 : embeddedItemCount,
      reusedItems: reusedItemIds.size,
      completedTexts: uniqueTexts.length,
      totalTexts: uniqueTexts.length,
    });
    return {
      ok: true,
      index,
      previousIndex,
      modelId,
      health,
      plan: staged.plan,
      embeddedTextCount: modelId === '' ? 0 : uniqueTexts.length,
      embeddedItemCount: modelId === '' ? 0 : embeddedItemCount,
      reusedItemCount: reusedItemIds.size,
      desiredItemCount: desired.length,
    };
  } catch (err) {
    if (err instanceof RecallEngineError) return fail(err);
    return fail(
      new RecallEngineError(
        'embedder-failed',
        `Recall index build failed: ${errorText(err, 'unknown error')}`,
        err,
      ),
    );
  }
}

/**
 * Hybrid search with keyword fallback. Never throws on embedder failure:
 * when the query cannot be embedded (or vectors are unusable/absent), the
 * result is exactly core keyword-only `rankRecall` and `fallbackReason`
 * says why.
 */
export async function searchRecall(
  options: SearchRecallOptions,
): Promise<SearchRecallResult> {
  const modelId = options.modelId ?? DEFAULT_RECALL_EMBEDDING_MODEL_ID;
  const keywordOnly = (reason: SearchFallbackReason): SearchRecallResult => ({
    results: rankRecall(options.query, options.items, {
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.weights !== undefined ? { weights: options.weights } : {}),
    }),
    usedVectors: false,
    fallbackReason: reason,
    modelId,
    queryVector: null,
  });

  try {
    if (typeof options.query !== 'string' || normalizeText(options.query) === '') {
      return keywordOnly('empty-query');
    }
    const index = options.index ?? null;
    if (!index) return keywordOnly('no-index');
    if (index.modelId !== modelId) return keywordOnly('model-mismatch');

    const vectors = vectorsFromRecallIndex(index, modelId);
    const desiredIds = new Set(desiredRecallItems(options.items).map((item) => item.id));
    if (!vectors.some((vector) => desiredIds.has(vector.itemId))) {
      return keywordOnly('missing-vectors');
    }
    if (!options.embedder) return keywordOnly('no-embedder');
    if (options.signal?.aborted) return keywordOnly('cancelled');

    let raw: readonly (readonly number[])[];
    try {
      raw = await callEmbedder(options.embedder, [truncateRecallEmbedText(options.query)], {
        modelId,
        ...(options.device !== undefined ? { device: options.device } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
      });
    } catch (err) {
      return keywordOnly(
        options.signal?.aborted === true || isAbortError(err) ? 'cancelled' : 'embedder-failed',
      );
    }
    if (options.signal?.aborted) return keywordOnly('cancelled');
    if (!Array.isArray(raw) || raw.length !== 1) return keywordOnly('invalid-query-vector');
    const queryRow = toNumberArray(raw[0]);
    if (queryRow === null || queryRow.length === 0) {
      return keywordOnly('invalid-query-vector');
    }
    const queryVector = l2Normalize(queryRow);
    if (!vectors.some((vector) => vector.values.length === queryVector.length)) {
      return keywordOnly('dimension-mismatch');
    }
    return {
      results: rankRecall(options.query, options.items, {
        queryVector,
        vectors,
        modelId,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.weights !== undefined ? { weights: options.weights } : {}),
      }),
      usedVectors: true,
      modelId,
      queryVector,
    };
  } catch {
    // Last-resort keyword-only result; search must not throw on embedder trouble.
    try {
      return keywordOnly('embedder-failed');
    } catch {
      return {
        results: [],
        usedVectors: false,
        fallbackReason: 'embedder-failed',
        modelId,
        queryVector: null,
      };
    }
  }
}

/** Whether one item may resurface under these preferences/history (core eligibility). */
export function isResurfaceItemEligible(
  item: RecallItem,
  options: ResurfaceEligibilityCheckOptions,
): boolean {
  return coreIsResurfaceEligible(item, {
    now: options.now,
    prefs: resolveResurfacePreferences(options.prefs),
    ...(options.history !== undefined ? { history: options.history } : {}),
    ...(options.currentUserId !== undefined ? { currentUserId: options.currentUserId } : {}),
  });
}

/** Deduped, id-sorted items eligible for resurfacing under these options. */
export function filterResurfaceEligibleItems(
  items: readonly RecallItem[],
  options: ResurfaceEligibilityCheckOptions,
): RecallItem[] {
  const prefs = resolveResurfacePreferences(options.prefs);
  return dedupeRecallItems(items).filter((item) =>
    coreIsResurfaceEligible(item, {
      now: options.now,
      prefs,
      ...(options.history !== undefined ? { history: options.history } : {}),
      ...(options.currentUserId !== undefined ? { currentUserId: options.currentUserId } : {}),
    }),
  );
}

/**
 * Select items to resurface for one slot and pair them with the generic
 * push payload. The payload never contains item text, titles, or ids.
 */
export function selectResurfaceForSlot(
  options: SelectResurfaceForSlotOptions,
): SelectResurfaceForSlotResult {
  const candidates = options.items ?? options.candidates ?? [];
  const items = selectResurfaceItems(candidates, {
    prefs: options.prefs,
    now: options.now,
    slotId: options.slotId,
    ...(options.history !== undefined ? { history: options.history } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.currentUserId !== undefined ? { currentUserId: options.currentUserId } : {}),
  });
  return { items, payload: buildResurfacePushPayload(), slotId: options.slotId };
}

const RECALL_KINDS: ReadonlySet<string> = new Set([
  'highlight',
  'note',
  'quote',
  'capture',
  'transcript',
]);

function toEpochMs(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Map generic stored records (imported highlights / annotations) to
 * `RecallItem`s. Records without a usable id or text are skipped; kinds
 * outside the recall taxonomy fall back to `'note'`; duplicates resolve
 * through the core canonical dedupe. See {@link RecallAnnotationRecord}.
 */
export function recallItemsFromAnnotations(
  records: readonly RecallAnnotationRecord[],
): RecallItem[] {
  const items: RecallItem[] = [];
  for (const record of records) {
    if (!record || typeof record.id !== 'string' || record.id === '') continue;
    const text =
      [record.text, record.quote, record.body].find((value) => typeof value === 'string') ?? '';
    const note =
      [record.note, record.note_text].find((value) => typeof value === 'string') ?? '';
    if (text.trim() === '' && note.trim() === '') continue;
    const kind: RecallItemKind =
      typeof record.kind === 'string' && RECALL_KINDS.has(record.kind)
        ? (record.kind as RecallItemKind)
        : 'note';
    const createdAt = toEpochMs(record.createdAt ?? record.created_at) ?? 0;
    const updatedAt = toEpochMs(record.updatedAt ?? record.updated_at);
    const bookId = record.bookId ?? record.book_id;
    const bookTitle = record.bookTitle ?? record.book_title;
    const ownerId = record.ownerId ?? record.owner_id;
    const visibility =
      record.hidden === true
        ? ('hidden' as const)
        : record.visibility === 'private' ||
            record.visibility === 'shared' ||
            record.visibility === 'hidden'
          ? record.visibility
          : undefined;
    items.push({
      id: record.id,
      kind,
      ...(bookId !== undefined ? { bookId } : {}),
      ...(bookTitle !== undefined ? { bookTitle } : {}),
      ...(record.chapter !== undefined ? { chapter: record.chapter } : {}),
      ...(record.location !== undefined ? { location: record.location } : {}),
      text,
      ...(note !== '' ? { note } : {}),
      createdAt,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
      ...(record.deleted === true ? { deleted: true } : {}),
      ...(record.tombstoned === true ? { tombstoned: true } : {}),
      ...(record.companion === true ? { companion: true } : {}),
    });
  }
  return dedupeRecallItems(items);
}

export interface RecallEngine {
  buildIndex(options: BuildRecallIndexOptions): Promise<BuildRecallIndexResult>;
  search(options: SearchRecallOptions): Promise<SearchRecallResult>;
  selectResurfaceForSlot(options: SelectResurfaceForSlotOptions): SelectResurfaceForSlotResult;
  isResurfaceItemEligible(
    item: RecallItem,
    options: ResurfaceEligibilityCheckOptions,
  ): boolean;
  filterResurfaceEligibleItems(
    items: readonly RecallItem[],
    options: ResurfaceEligibilityCheckOptions,
  ): RecallItem[];
}

/** Bind default deps (embedder/model/clock/progress) into a reusable engine object. */
export function createRecallEngine(deps: RecallEngineDeps = {}): RecallEngine {
  return {
    buildIndex: (options) =>
      buildRecallIndex({
        ...options,
        modelId: options.modelId ?? deps.modelId,
        embedder: options.embedder ?? deps.embedder,
        batchSize: options.batchSize ?? deps.batchSize,
        device: options.device ?? deps.device,
        onProgress: options.onProgress ?? deps.onProgress,
      }),
    search: (options) =>
      searchRecall({
        ...options,
        modelId: options.modelId ?? deps.modelId,
        embedder: options.embedder ?? deps.embedder,
        device: options.device ?? deps.device,
        now: resolveNow(deps.now, options.now),
      }),
    selectResurfaceForSlot,
    isResurfaceItemEligible,
    filterResurfaceEligibleItems,
  };
}