/**
 * Marge "Recall and Resurface" — pure domain layer for local hybrid search
 * over the reader's highlights, notes, quotes, captures, and transcripts,
 * plus opt-in, deterministic resurfacing of saved items.
 *
 * Everything here is pure and platform-free (browser worker and Node
 * alike): no storage, network, model, clock, or `Math.random` access.
 * Callers inject embedding vectors, timestamps, UTC offsets, and seeds.
 *
 * - `rank.ts` — deterministic hybrid ranker (BM25 + cosine, exact-quote
 *   dominance) governed by `RECALL_RANKER_CONFIG`.
 * - `indexLifecycle.ts` — embedding-index planning/application, health
 *   classification, and crash-safe staged generations.
 * - `resurface.ts` — seeded slot-based selection, quiet hours, slot
 *   due-ness in civil time, history pruning, and the generic push payload.
 */

export * from './indexLifecycle';
export * from './rank';
export * from './resurface';
export * from './types';