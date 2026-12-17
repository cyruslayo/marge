/**
 * Deterministic hybrid ranking for local recall search.
 *
 * Formula (versioned by {@link RECALL_RANKER_CONFIG}):
 *
 * 1. **Keyword (BM25).** Each item's searchable text is `text + note`,
 *    tokenized by {@link tokenizeForRecall}. For every unique query token,
 *    `idf = ln(1 + (N − df + 0.5) / (df + 0.5))` (the always-positive
 *    Robertson form, `N` = eligible corpus size, `df` = documents containing
 *    the token), and the token contributes
 *    `idf · tf·(k1+1) / (tf + k1·(1 − b + b·dl/avgdl))`.
 * 2. **Vector (cosine).** When a query vector, a `modelId`, and an item
 *    vector of the same model and dimension exist, cosine similarity is
 *    computed. Its contribution is `vectorWeight · max(cosine, 0)`; negative
 *    cosine never penalises a keyword hit. A missing/mismatched model simply
 *    removes the vector term (keyword-only fallback).
 * 3. **Recency (bounded).** When the caller injects a finite `now`, each hit
 *    gains `recencyBoostMax · 0.5^(ageDays / recencyHalfLifeDays)`, where age
 *    is measured from `updatedAt ?? createdAt` (future stamps clamp to age
 *    0). The boost therefore lies in `[0, recencyBoostMax]` — small next to
 *    typical BM25/vector terms — and is exactly 0 when `now` is omitted or
 *    non-finite, so time-invariant callers see unchanged scores. Recency
 *    never creates a hit: inclusion still requires a keyword, vector, or
 *    exact-quote signal.
 * 4. **Combined score** is
 *    `keywordWeight · bm25 + vectorContribution + recencyBoost`.
 *
 * Ordering is total and stable: exact-quote matches first, then combined
 * score descending, then item id ascending. An *exact quote* means the query
 * token sequence occurs as a contiguous subsequence of the item's text
 * tokens (after {@link normalizeText} and tokenization). Exact matches form
 * a hard tier above every vector-only result, regardless of weights or
 * recency.
 *
 * An item is returned only when it has a positive signal: `bm25 > 0`, a
 * usable cosine `> 0`, or an exact-quote match. Corpus statistics are always
 * accumulated in item-id order, so results (including float scores) are
 * identical for any permutation of the input arrays.
 */

import { normalizeText } from '../textNormalize';
import type { RecallCitation, RecallItem, RecallVector } from './types';

/**
 * The single source of truth for ranking weights and the formula version.
 * Tests and any future reference implementation must read this config rather
 * than hard-coding numbers, so the documented formula cannot drift.
 */
export const RECALL_RANKER_CONFIG = Object.freeze({
  /** Bump when the scoring formula changes so stored scores stay interpretable. */
  version: 2,
  keywordWeight: 1.0,
  vectorWeight: 0.7,
  /** BM25 saturation (k1) and length-normalisation (b) parameters. */
  bm25k1: 1.2,
  bm25b: 0.75,
  /**
   * Maximum additive recency boost in score units, decayed with a half-life
   * of `recencyHalfLifeDays` (0.15 is small next to a 0.7-max vector term or
   * a typical multi-token BM25 score, so recency tips near-ties rather than
   * overturning materially better matches).
   */
  recencyBoostMax: 0.15,
  recencyHalfLifeDays: 90,
  /** Default number of results when the caller does not pass `limit`. */
  defaultLimit: 50,
  /** Characters of context kept on each side of a snippet match. */
  snippetContextChars: 48,
  /** Maximum characters of snippet text before head-only truncation. */
  snippetMaxChars: 160,
});

/** Caller-overridable ranking weights. Invalid values fall back to the config defaults. */
export interface RecallRankWeights {
  keywordWeight?: number;
  vectorWeight?: number;
}

export interface RankRecallOptions {
  /** Injected embedding of the query, from the same model as `modelId`. Omit for keyword-only search. */
  queryVector?: readonly number[];
  /** Injected item embeddings. Only vectors whose `modelId` equals `options.modelId` are used. */
  vectors?: readonly RecallVector[];
  /** Model that produced `queryVector` and the usable item vectors. Omit to force keyword-only search. */
  modelId?: string;
  /**
   * Injected "now" (epoch ms) enabling the bounded recency boost from
   * `RECALL_RANKER_CONFIG` (see `computeRecallRecencyBoost`). Omit, or pass a
   * non-finite value, for time-invariant ranking with zero recency.
   */
  now?: number;
  weights?: RecallRankWeights;
  /** Maximum results to return. Defaults to `RECALL_RANKER_CONFIG.defaultLimit`. */
  limit?: number;
}

/** The score breakdown for one hit, so the UI can explain an ordering. */
export interface RecallSearchResult {
  item: RecallItem;
  /** Combined score actually used for ordering (within the exact-quote tier). */
  score: number;
  /** Raw BM25 keyword score, before `keywordWeight`. */
  keywordScore: number;
  /** Cosine similarity in [−1, 1], or `null` when no usable vector pair exists. */
  vectorScore: number | null;
  /**
   * Additive recency component actually included in `score`, in
   * `[0, RECALL_RANKER_CONFIG.recencyBoostMax]`. Exactly 0 unless a finite
   * `now` was supplied.
   */
  recencyBoost: number;
  /** Whether the query occurs verbatim (token-contiguous) in the item text. */
  exactQuote: boolean;
  /** Bounded excerpt around the first match (or the item head for vector-only hits). */
  matchedSnippet: string;
  citation: RecallCitation;
}

/**
 * Tokenize recall text for BM25 and phrase matching: NFKC-normalize,
 * unify quotes, collapse whitespace, lowercase (via `normalizeText`), then
 * split on every run of non-letter/non-number characters. Punctuation is a
 * separator, never part of a token; there is no stopword removal.
 */
export function tokenizeForRecall(text: string): string[] {
  const normalized = normalizeText(text);
  if (!normalized) return [];
  return normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Whether `query`'s token sequence occurs contiguously among `text`'s
 * tokens. This is normalized substring matching at token granularity:
 * case, curly quotes, and punctuation differences do not matter, but a
 * partial word (`art` inside `article`) does not count.
 */
export function hasExactQuoteMatch(text: string, query: string): boolean {
  const queryTokens = tokenizeForRecall(query);
  const textTokens = tokenizeForRecall(text);
  if (queryTokens.length === 0 || textTokens.length === 0) return false;
  if (queryTokens.length > textTokens.length) return false;
  for (let start = 0; start + queryTokens.length <= textTokens.length; start++) {
    let matches = true;
    for (let i = 0; i < queryTokens.length; i++) {
      if (textTokens[start + i] !== queryTokens[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

/**
 * Cosine similarity of two equal-dimension vectors, or `null` when the pair
 * is unusable: different lengths, empty, a zero norm, or any non-finite
 * component. Callers treat `null` as "no vector signal".
 */
export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number | null {
  if (a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i];
    const bv = b[i];
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return null;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return null;
  const cosine = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  if (!Number.isFinite(cosine)) return null;
  // Clamp float overshoot (e.g. 1.0000000002 for identical vectors).
  return Math.max(-1, Math.min(1, cosine));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Bounded recency contribution for one item:
 * `recencyBoostMax · 0.5^(ageDays / recencyHalfLifeDays)` with age measured
 * from `updatedAt ?? createdAt` to the injected `now` (future stamps clamp
 * to age 0). Returns exactly 0 when `now` is omitted/non-finite or the
 * item's stamp is non-finite, so time-invariant callers are unaffected.
 */
export function computeRecallRecencyBoost(
  item: Pick<RecallItem, 'createdAt' | 'updatedAt'>,
  now: number | undefined,
): number {
  if (now === undefined || !Number.isFinite(now)) return 0;
  const stamp = item.updatedAt ?? item.createdAt;
  if (!Number.isFinite(stamp)) return 0;
  const ageDays = Math.max(0, (now - stamp) / DAY_MS);
  const { recencyBoostMax, recencyHalfLifeDays } = RECALL_RANKER_CONFIG;
  return recencyBoostMax * Math.pow(0.5, ageDays / recencyHalfLifeDays);
}

function sanitizeWeight(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Resolve caller weights against {@link RECALL_RANKER_CONFIG}; invalid entries take the defaults. */
export function resolveRecallWeights(
  weights?: RecallRankWeights,
): { keywordWeight: number; vectorWeight: number } {
  return {
    keywordWeight: sanitizeWeight(weights?.keywordWeight, RECALL_RANKER_CONFIG.keywordWeight),
    vectorWeight: sanitizeWeight(weights?.vectorWeight, RECALL_RANKER_CONFIG.vectorWeight),
  };
}

function sanitizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return RECALL_RANKER_CONFIG.defaultLimit;
  return Math.max(0, Math.floor(limit));
}

/** Canonical serialization used only to break duplicate-id ties deterministically. */
function canonicalItemKey(item: RecallItem): string {
  return [
    item.kind,
    item.bookId ?? '',
    item.bookTitle ?? '',
    item.chapter ?? '',
    item.location ?? '',
    item.text,
    item.note ?? '',
    String(item.createdAt),
    String(item.updatedAt ?? ''),
    item.visibility ?? '',
    item.ownerId ?? '',
    item.deleted ? '1' : '0',
    item.tombstoned ? '1' : '0',
    item.companion ? '1' : '0',
  ].join('\u0000');
}

/**
 * Suppression severity for duplicate resolution: tombstoned > deleted >
 * hidden > live. Any suppressed copy (severity > 0) suppresses the whole id.
 */
function suppressionSeverity(item: RecallItem): number {
  if (item.tombstoned) return 3;
  if (item.deleted) return 2;
  if (item.visibility === 'hidden') return 1;
  return 0;
}

/**
 * Ordering stamp for duplicate resolution. Non-finite stamps (NaN,
 * ±Infinity) count as −Infinity deterministically — never first-wins — so a
 * corrupt timestamp can neither resurrect a suppressed copy nor win by
 * input position.
 */
function finiteStamp(item: RecallItem): number {
  const stamp = item.updatedAt ?? item.createdAt;
  return Number.isFinite(stamp) ? stamp : -Infinity;
}

function candidateBeats(candidate: RecallItem, current: RecallItem): boolean {
  const candidateSeverity = suppressionSeverity(candidate);
  const currentSeverity = suppressionSeverity(current);
  if (candidateSeverity !== currentSeverity) return candidateSeverity > currentSeverity;
  const candidateStamp = finiteStamp(candidate);
  const currentStamp = finiteStamp(current);
  if (candidateStamp !== currentStamp) return candidateStamp > currentStamp;
  return canonicalItemKey(candidate) < canonicalItemKey(current);
}

/**
 * Resolve duplicate item ids to a single canonical winner so every consumer
 * is input-order independent. Resolution is conservative: if *any* copy of
 * an id is tombstoned, deleted, or hidden, that suppressed copy wins
 * outright regardless of timestamps, so a live duplicate can never resurrect
 * a suppressed item in ranking, indexing, or resurfacing. Among copies of
 * equal severity the greatest finite `updatedAt ?? createdAt` wins
 * (non-finite stamps count as −Infinity); remaining ties go to the smallest
 * canonical serialization. The result is sorted by id ascending and may
 * contain suppressed winners — consumers filter them via
 * `isVisibleRecallItem`.
 */
export function dedupeRecallItems(items: readonly RecallItem[]): RecallItem[] {
  const winners = new Map<string, RecallItem>();
  for (const item of items) {
    const current = winners.get(item.id);
    if (!current || candidateBeats(item, current)) {
      winners.set(item.id, item);
    }
  }
  return Array.from(winners.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Whether an item may surface at all: not deleted, not tombstoned, not hidden. */
export function isVisibleRecallItem(item: RecallItem): boolean {
  return !item.deleted && !item.tombstoned && item.visibility !== 'hidden';
}

function isSearchableItem(item: RecallItem): boolean {
  return item.text.trim() !== '' || (item.note?.trim() ?? '') !== '';
}

/** Choose the canonical vector for an item among same-model duplicates (order independent). */
function usableVectorByItem(
  vectors: readonly RecallVector[] | undefined,
  modelId: string | undefined,
): Map<string, RecallVector> {
  const byItem = new Map<string, RecallVector>();
  if (!modelId || !vectors) return byItem;
  for (const vector of vectors) {
    if (vector.modelId !== modelId) continue;
    const current = byItem.get(vector.itemId);
    if (!current || vector.values.join(',') < current.values.join(',')) {
      byItem.set(vector.itemId, vector);
    }
  }
  return byItem;
}

function buildSnippet(item: RecallItem, queryTokens: readonly string[]): string {
  const source = item.text.trim() !== '' ? item.text : (item.note ?? '');
  const context = RECALL_RANKER_CONFIG.snippetContextChars;
  const lower = source.toLowerCase();
  let matchIndex = -1;
  let matchLength = 0;
  for (const token of queryTokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (matchIndex < 0 || idx < matchIndex)) {
      matchIndex = idx;
      matchLength = token.length;
    }
  }
  if (matchIndex < 0) {
    const head = source.slice(0, RECALL_RANKER_CONFIG.snippetMaxChars).trim();
    return source.length > RECALL_RANKER_CONFIG.snippetMaxChars ? `${head}…` : head;
  }
  const start = Math.max(0, matchIndex - context);
  const end = Math.min(source.length, matchIndex + matchLength + context);
  const body = source.slice(start, end).trim();
  return `${start > 0 ? '…' : ''}${body}${end < source.length ? '…' : ''}`;
}

function citationFor(item: RecallItem): RecallCitation {
  const citation: RecallCitation = {};
  if (item.bookId !== undefined) citation.bookId = item.bookId;
  if (item.bookTitle !== undefined) citation.bookTitle = item.bookTitle;
  if (item.chapter !== undefined) citation.chapter = item.chapter;
  if (item.location !== undefined) citation.location = item.location;
  return citation;
}

/**
 * Rank `items` against `query`. See the module doc for the exact formula.
 * Empty/whitespace (or tokenless) queries return `[]`. Items without a
 * usable vector still rank by keyword alone.
 */
export function rankRecall(
  query: string,
  items: readonly RecallItem[],
  options: RankRecallOptions = {},
): RecallSearchResult[] {
  if (normalizeText(query) === '') return [];
  const queryTokens = Array.from(new Set(tokenizeForRecall(query)));
  if (queryTokens.length === 0) return [];
  const limit = sanitizeLimit(options.limit);
  if (limit === 0) return [];

  const corpus = dedupeRecallItems(items).filter(
    (item) => isVisibleRecallItem(item) && isSearchableItem(item),
  );
  if (corpus.length === 0) return [];

  const weights = resolveRecallWeights(options.weights);
  const { bm25k1, bm25b } = RECALL_RANKER_CONFIG;

  // Corpus statistics, accumulated in id order (corpus is id-sorted) so the
  // floating-point sums are identical for any input permutation.
  const docTokens = corpus.map((item) =>
    tokenizeForRecall(item.note ? `${item.text} ${item.note}` : item.text),
  );
  const docFreq = new Map<string, number>();
  let totalLength = 0;
  for (const tokens of docTokens) {
    totalLength += tokens.length;
    for (const token of new Set(tokens)) {
      docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
    }
  }
  const avgdl = totalLength / corpus.length;
  const idfByToken = new Map<string, number>();
  for (const token of queryTokens) {
    const df = docFreq.get(token) ?? 0;
    idfByToken.set(
      token,
      Math.log(1 + (corpus.length - df + 0.5) / (df + 0.5)),
    );
  }

  const useVectors = options.queryVector !== undefined && options.modelId !== undefined;
  const vectorByItem = useVectors
    ? usableVectorByItem(options.vectors, options.modelId)
    : new Map<string, RecallVector>();

  const results: RecallSearchResult[] = [];
  for (let i = 0; i < corpus.length; i++) {
    const item = corpus[i];
    const tokens = docTokens[i];
    const termFreq = new Map<string, number>();
    for (const token of tokens) {
      if (idfByToken.has(token)) termFreq.set(token, (termFreq.get(token) ?? 0) + 1);
    }
    let keywordScore = 0;
    if (avgdl > 0) {
      for (const token of queryTokens) {
        const tf = termFreq.get(token) ?? 0;
        if (tf === 0) continue;
        const idf = idfByToken.get(token) ?? 0;
        const denom = tf + bm25k1 * (1 - bm25b + (bm25b * tokens.length) / avgdl);
        keywordScore += (idf * (tf * (bm25k1 + 1))) / denom;
      }
    }

    let vectorScore: number | null = null;
    if (useVectors && options.queryVector) {
      const vector = vectorByItem.get(item.id);
      if (vector) vectorScore = cosineSimilarity(options.queryVector, vector.values);
    }

    const exactQuote = hasExactQuoteMatch(item.text, query);
    const hasKeywordSignal = keywordScore > 0;
    const hasVectorSignal = vectorScore !== null && vectorScore > 0;
    if (!hasKeywordSignal && !hasVectorSignal && !exactQuote) continue;

    const recencyBoost = computeRecallRecencyBoost(item, options.now);
    const score =
      weights.keywordWeight * keywordScore +
      weights.vectorWeight * (vectorScore !== null ? Math.max(vectorScore, 0) : 0) +
      recencyBoost;

    results.push({
      item,
      score,
      keywordScore,
      vectorScore,
      recencyBoost,
      exactQuote,
      matchedSnippet: buildSnippet(item, queryTokens),
      citation: citationFor(item),
    });
  }

  results.sort((a, b) => {
    if (a.exactQuote !== b.exactQuote) return a.exactQuote ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });
  return results.slice(0, limit);
}

export interface RecallPage {
  items: RecallSearchResult[];
  total: number;
  offset: number;
  limit: number;
  /** Offset of the next page, or `null` when this page reaches the end. */
  nextOffset: number | null;
}

/**
 * Slice a ranked result list into one page. Walking `nextOffset` visits each
 * hit exactly once. A `limit` of 0 yields an empty page with no successor.
 */
export function paginateRecallResults(
  results: readonly RecallSearchResult[],
  options: { offset?: number; limit?: number } = {},
): RecallPage {
  const offset =
    options.offset !== undefined && Number.isFinite(options.offset)
      ? Math.max(0, Math.floor(options.offset))
      : 0;
  const limit = sanitizeLimit(options.limit);
  const items = limit === 0 ? [] : results.slice(offset, offset + limit);
  const nextOffset = limit > 0 && offset + limit < results.length ? offset + limit : null;
  return { items, total: results.length, offset, limit, nextOffset };
}