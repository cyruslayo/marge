import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../test/pbt';
import {
  buildRecallIndex as buildCoreRecallIndex,
  computeRecallContentHash,
  type RecallIndex,
} from '../core/recall/indexLifecycle';
import {
  cosineSimilarity,
  dedupeRecallItems,
  isVisibleRecallItem,
  rankRecall,
  type RecallSearchResult,
} from '../core/recall/rank';
import {
  buildResurfacePushPayload,
  isResurfaceEligible as coreIsResurfaceEligible,
  resolveResurfacePreferences,
  selectResurfaceItems,
  type ResurfaceHistoryEntry,
  type ResurfacePreferences,
} from '../core/recall/resurface';
import type { RecallItem } from '../core/recall/types';
import {
  EmbeddingClient,
  type EmbeddingWorkerLike,
} from './embeddingClient';
import {
  buildRecallIndex,
  createRecallEngine,
  desiredRecallItems,
  filterResurfaceEligibleItems,
  isResurfaceItemEligible,
  MAX_RECALL_EMBED_BATCH_SIZE,
  MAX_RECALL_EMBED_TEXT_CHARS,
  recallItemEmbedText,
  recallItemsFromAnnotations,
  searchRecall,
  selectResurfaceForSlot,
  truncateRecallEmbedText,
  vectorsFromRecallIndex,
  RecallEngineError,
  type RecallEmbedder,
  type RecallEmbedderOptions,
} from './recallEngine';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const MODEL = 'model-a';
const MODEL_B = 'model-b';

function makeAbortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** Deterministic per-text vector (so incremental builds converge with rebuilds). */
function defaultVector(text: string): number[] {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return [(hash % 5) + 1, (hash % 3) + 1, 1];
}

interface FakeEmbedderOptions {
  failAll?: boolean;
  failOnCalls?: ReadonlySet<number>;
  vectorFor?: (text: string) => number[];
  onCall?: (callIndex: number, texts: readonly string[]) => void;
}

class FakeEmbedder implements RecallEmbedder {
  readonly calls: { texts: string[]; modelId?: string }[] = [];

  constructor(private readonly options: FakeEmbedderOptions = {}) {}

  async embedTexts(
    texts: readonly string[],
    options?: RecallEmbedderOptions,
  ): Promise<number[][]> {
    const callIndex = this.calls.length;
    this.calls.push({ texts: [...texts], modelId: options?.modelId });
    if (options?.signal?.aborted) throw makeAbortError();
    this.options.onCall?.(callIndex, texts);
    if (options?.signal?.aborted) throw makeAbortError();
    if (this.options.failAll || this.options.failOnCalls?.has(callIndex)) {
      throw new Error('embedder unavailable');
    }
    return texts.map((text) =>
      this.options.vectorFor ? this.options.vectorFor(text) : defaultVector(text),
    );
  }

  get callCount(): number {
    return this.calls.length;
  }

  get embeddedTexts(): string[] {
    return this.calls.flatMap((call) => call.texts);
  }
}

function makeItem(id: string, text: string, overrides: Partial<RecallItem> = {}): RecallItem {
  return { id, kind: 'highlight', text, createdAt: NOW, ...overrides };
}

function indexContent(index: RecallIndex) {
  return { modelId: index.modelId, entries: index.entries };
}

function summarize(results: readonly RecallSearchResult[]) {
  return results.map((result) => ({
    id: result.item.id,
    score: result.score,
    keywordScore: result.keywordScore,
    vectorScore: result.vectorScore,
    recencyBoost: result.recencyBoost,
    exactQuote: result.exactQuote,
    matchedSnippet: result.matchedSnippet,
    citation: result.citation,
  }));
}

describe('buildRecallIndex (engine)', () => {
  it('first build embeds each unique text once and indexes every item', async () => {
    const items = [
      makeItem('a', 'same words'),
      makeItem('b', 'same words'),
      makeItem('c', 'other words'),
    ];
    const embedder = new FakeEmbedder();
    const result = await buildRecallIndex({ items, previousIndex: null, modelId: MODEL, embedder });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(embedder.embeddedTexts).toEqual(['same words', 'other words']);
    expect(Object.keys(result.index.entries).sort()).toEqual(['a', 'b', 'c']);
    expect(result.index.generation).toBe(1);
    expect(result.embeddedTextCount).toBe(2);
    expect(result.embeddedItemCount).toBe(3);
    expect(result.reusedItemCount).toBe(0);
    expect(result.health.status).toBe('healthy');
    expect(vectorsFromRecallIndex(result.index, MODEL).map((v) => v.itemId)).toEqual([
      'a',
      'b',
      'c',
    ]);
    // Identical texts get identical values, in distinct vector objects.
    expect(result.index.entries['a'].vector?.values).toEqual(
      result.index.entries['b'].vector?.values,
    );
    expect(result.index.entries['a'].vector).not.toBe(result.index.entries['b'].vector);
  });

  it('never re-embeds unchanged items and preserves their vectors verbatim', async () => {
    const items = [makeItem('a', 'alpha words'), makeItem('b', 'beta words')];
    const first = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!first.ok) throw new Error('expected success');
    const secondEmbedder = new FakeEmbedder({ failAll: true });
    const second = await buildRecallIndex({
      items,
      previousIndex: first.index,
      modelId: MODEL,
      embedder: secondEmbedder,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected success');
    expect(secondEmbedder.callCount).toBe(0);
    expect(indexContent(second.index)).toEqual(indexContent(first.index));
    expect(second.index.generation).toBe(first.index.generation);
    expect(second.reusedItemCount).toBe(2);
  });

  it('preserves externally built vectors exactly (no renormalization of reused vectors)', async () => {
    const items = [makeItem('a', 'alpha words')];
    const previous = buildCoreRecallIndex(items, {
      modelId: MODEL,
      vectors: [{ itemId: 'a', modelId: MODEL, values: [2, 0] }],
    });
    const embedder = new FakeEmbedder({ failAll: true });
    const result = await buildRecallIndex({
      items,
      previousIndex: previous,
      modelId: MODEL,
      embedder,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(embedder.callCount).toBe(0);
    expect(result.index.entries['a'].vector?.values).toEqual([2, 0]);
  });

  it('incremental add/edit/delete embeds only the edited text', async () => {
    const before = [
      makeItem('keep', 'unchanged words'),
      makeItem('edit', 'old words'),
      makeItem('drop', 'doomed words'),
    ];
    const first = await buildRecallIndex({
      items: before,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!first.ok) throw new Error('expected success');
    const after = [
      makeItem('keep', 'unchanged words'),
      makeItem('edit', 'new words'),
      // Identical content to 'keep': reused by content hash, not re-embedded.
      makeItem('fresh', 'unchanged words'),
    ];
    const embedder = new FakeEmbedder();
    const result = await buildRecallIndex({
      items: after,
      previousIndex: first.index,
      modelId: MODEL,
      embedder,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(embedder.embeddedTexts).toEqual(['new words']);
    expect(Object.keys(result.index.entries).sort()).toEqual(['edit', 'fresh', 'keep']);
    expect(result.index.entries['keep'].vector?.values).toEqual(
      first.index.entries['keep'].vector?.values,
    );
    expect(result.index.entries['fresh'].vector?.values).toEqual(
      first.index.entries['keep'].vector?.values,
    );
    expect(result.index.generation).toBe(first.index.generation + 1);
  });

  it('a model change triggers a full rebuild', async () => {
    const items = [makeItem('a', 'alpha words'), makeItem('b', 'beta words')];
    const first = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!first.ok) throw new Error('expected success');
    const embedder = new FakeEmbedder();
    const result = await buildRecallIndex({
      items,
      previousIndex: first.index,
      modelId: MODEL_B,
      embedder,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect([...embedder.embeddedTexts].sort()).toEqual(['alpha words', 'beta words']);
    expect(result.index.modelId).toBe(MODEL_B);
    for (const entry of Object.values(result.index.entries)) {
      expect(entry.modelId).toBe(MODEL_B);
      expect(entry.vector?.modelId).toBe(MODEL_B);
    }
    expect(result.reusedItemCount).toBe(0);
  });

  it('a mid-build embedder failure leaves the previous index identical (no partial commit)', async () => {
    const before = [makeItem('a', 'alpha words')];
    const first = await buildRecallIndex({
      items: before,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!first.ok) throw new Error('expected success');
    const snapshot = JSON.stringify(first.index);
    const after = [
      makeItem('a', 'alpha words'),
      makeItem('b', 'brand new words'),
      makeItem('c', 'more new words'),
    ];
    const embedder = new FakeEmbedder({ failOnCalls: new Set([1]) });
    const result = await buildRecallIndex({
      items: after,
      previousIndex: first.index,
      modelId: MODEL,
      embedder,
      batchSize: 1,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBeInstanceOf(RecallEngineError);
    expect(result.error.code).toBe('embedder-failed');
    expect(result.index).toBe(first.index);
    expect(JSON.stringify(first.index)).toBe(snapshot);
    expect(embedder.callCount).toBe(2); // first batch succeeded, second failed: discarded
  });

  it('cancellation (pre-aborted, abort-during-flight, signal-ignoring embedder) leaves previous untouched', async () => {
    const items = [makeItem('a', 'alpha words'), makeItem('b', 'beta words')];
    const first = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!first.ok) throw new Error('expected success');
    const after = [...items, makeItem('c', 'gamma words')];

    // Pre-aborted: embedder never called.
    const pre = new AbortController();
    pre.abort();
    const preEmbedder = new FakeEmbedder();
    const preResult = await buildRecallIndex({
      items: after,
      previousIndex: first.index,
      modelId: MODEL,
      embedder: preEmbedder,
      signal: pre.signal,
    });
    expect(preResult.ok).toBe(false);
    if (preResult.ok) throw new Error('expected failure');
    expect(preResult.error.code).toBe('cancelled');
    expect(preResult.index).toBe(first.index);
    expect(preEmbedder.callCount).toBe(0);

    // Embedder respects the signal and is aborted mid-call.
    const mid = new AbortController();
    const midEmbedder = new FakeEmbedder({
      onCall: () => mid.abort(),
    });
    const midResult = await buildRecallIndex({
      items: after,
      previousIndex: first.index,
      modelId: MODEL,
      embedder: midEmbedder,
      signal: mid.signal,
    });
    expect(midResult.ok).toBe(false);
    if (midResult.ok) throw new Error('expected failure');
    expect(midResult.error.code).toBe('cancelled');
    expect(midResult.index).toBe(first.index);

    // Embedder ignores the signal and resolves anyway: still discarded.
    const late = new AbortController();
    const ignoring: RecallEmbedder = {
      embedTexts: async (texts) => {
        late.abort();
        return texts.map((text) => defaultVector(text));
      },
    };
    const lateResult = await buildRecallIndex({
      items: after,
      previousIndex: first.index,
      modelId: MODEL,
      embedder: ignoring,
      signal: late.signal,
    });
    expect(lateResult.ok).toBe(false);
    if (lateResult.ok) throw new Error('expected failure');
    expect(lateResult.error.code).toBe('cancelled');
    expect(lateResult.index).toBe(first.index);
  });

  it('requires an embedder only when embedding is actually needed', async () => {
    const items = [makeItem('a', 'alpha words')];
    const missing = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error('expected failure');
    expect(missing.error.code).toBe('no-embedder');
    expect(missing.index).toBeNull();

    const built = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
    });
    if (!built.ok) throw new Error('expected success');
    const reused = await buildRecallIndex({
      items,
      previousIndex: built.index,
      modelId: MODEL,
    });
    expect(reused.ok).toBe(true);
  });

  it('normalizes newly embedded vectors and rejects invalid vectors', async () => {
    const items = [makeItem('a', 'alpha words')];
    const scaled = new FakeEmbedder({ vectorFor: () => [30, 40] });
    const ok = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: scaled,
    });
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error('expected success');
    const values = ok.index.entries['a'].vector?.values ?? [];
    expect(values[0]).toBeCloseTo(0.6, 12);
    expect(values[1]).toBeCloseTo(0.8, 12);

    const empty: RecallEmbedder = { embedTexts: async (texts) => texts.map(() => []) };
    const bad = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: empty,
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) throw new Error('expected failure');
    expect(bad.error.code).toBe('invalid-vectors');
    expect(bad.index).toBeNull();
  });

  it('batch size and input order do not change the built index', async () => {
    const items = [
      makeItem('a', 'alpha words'),
      makeItem('b', 'beta words'),
      makeItem('c', 'gamma words'),
      makeItem('d', 'delta words'),
    ];
    const byOne = new FakeEmbedder();
    const r1 = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: byOne,
      batchSize: 1,
    });
    const reversed = new FakeEmbedder();
    const r2 = await buildRecallIndex({
      items: [...items].reverse(),
      previousIndex: null,
      modelId: MODEL,
      embedder: reversed,
      batchSize: 100,
    });
    if (!r1.ok || !r2.ok) throw new Error('expected success');
    expect(indexContent(r2.index)).toEqual(indexContent(r1.index));
    expect([...reversed.embeddedTexts].sort()).toEqual([...byOne.embeddedTexts].sort());
    expect(byOne.callCount).toBe(4);
    expect(reversed.callCount).toBe(1);
  });

  it('truncates oversized text and notes to the worker limit and dedupes by truncated text', async () => {
    const prefix = 'x'.repeat(MAX_RECALL_EMBED_TEXT_CHARS);
    const longNote = 'n'.repeat(MAX_RECALL_EMBED_TEXT_CHARS + 25);
    const items = [
      makeItem('long-a', prefix + ' tail A', { note: 'note after the limit' }),
      makeItem('long-b', prefix + ' tail B'),
      makeItem('long-note', 'lead', { note: longNote }),
      makeItem('short', 'short text'),
    ];
    const received: string[] = [];
    const strictEmbedder: RecallEmbedder = {
      embedTexts: async (texts) => {
        if (texts.length > MAX_RECALL_EMBED_BATCH_SIZE) throw new Error('batch too large');
        for (const text of texts) {
          if (text.length > MAX_RECALL_EMBED_TEXT_CHARS) throw new Error('text too long');
        }
        received.push(...texts);
        return texts.map((text) => defaultVector(text));
      },
    };
    const result = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: strictEmbedder,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    const expectedNoteText = truncateRecallEmbedText(recallItemEmbedText(items[2]));
    expect(expectedNoteText).toHaveLength(MAX_RECALL_EMBED_TEXT_CHARS);
    expect(received).toHaveLength(3);
    expect(received.every((text) => text.length <= MAX_RECALL_EMBED_TEXT_CHARS)).toBe(true);
    expect(received).toContain(prefix);
    expect(received).toContain(expectedNoteText);
    expect(received).toContain('short text');
    expect(result.embeddedTextCount).toBe(3);
    expect(result.embeddedItemCount).toBe(4);
    expect(Object.keys(result.index.entries).sort()).toEqual([
      'long-a',
      'long-b',
      'long-note',
      'short',
    ]);
    // Deduped long items share the vector from the truncated text.
    expect(result.index.entries['long-a'].vector?.values).toEqual(
      result.index.entries['long-b'].vector?.values,
    );
    expect(result.health.status).toBe('healthy');
  });

  it('clamps batch size to the worker limit before calling the embedder', async () => {
    const count = MAX_RECALL_EMBED_BATCH_SIZE + 8;
    const items = Array.from({ length: count }, (_, i) =>
      makeItem('item-' + i, 'unique text ' + i),
    );
    const batchSizes: number[] = [];
    const strictEmbedder: RecallEmbedder = {
      embedTexts: async (texts) => {
        if (texts.length > MAX_RECALL_EMBED_BATCH_SIZE) throw new Error('batch too large');
        for (const text of texts) {
          if (text.length > MAX_RECALL_EMBED_TEXT_CHARS) throw new Error('text too long');
        }
        batchSizes.push(texts.length);
        return texts.map((text) => defaultVector(text));
      },
    };
    const progress: Array<{ totalTexts?: number; batchCount?: number; batchIndex?: number }> = [];
    const result = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: strictEmbedder,
      batchSize: 10_000,
      onProgress: (event) => {
        if (event.phase === 'embedding' && event.batchIndex !== undefined) {
          progress.push({
            totalTexts: event.totalTexts,
            batchCount: event.batchCount,
            batchIndex: event.batchIndex,
          });
        }
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(batchSizes).toEqual([MAX_RECALL_EMBED_BATCH_SIZE, 8]);
    expect(batchSizes.every((size) => size <= MAX_RECALL_EMBED_BATCH_SIZE)).toBe(true);
    expect(result.embeddedTextCount).toBe(count);
    expect(result.embeddedItemCount).toBe(count);
    expect(Object.keys(result.index.entries)).toHaveLength(count);
    expect(progress.map((event) => event.batchIndex)).toEqual([0, 1]);
    expect(progress.every((event) => event.totalTexts === count)).toBe(true);
    expect(progress.every((event) => event.batchCount === 2)).toBe(true);
  });

  it('reports progress phases without letting a throwing listener break the build', async () => {
    const phases: string[] = [];
    const result = await buildRecallIndex({
      items: [makeItem('a', 'alpha words')],
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder(),
      onProgress: (progress) => {
        phases.push(progress.phase);
        throw new Error('listener bug');
      },
    });
    expect(result.ok).toBe(true);
    expect(phases).toContain('planning');
    expect(phases).toContain('embedding');
    expect(phases).toContain('done');
  });
});

describe('searchRecall (engine)', () => {
  const items = [
    makeItem('river', 'the river runs deep and quiet'),
    makeItem('sea', 'sea voyage tale'),
    makeItem('mountain', 'mountain high tale'),
  ];

  function semanticVector(text: string): number[] {
    if (text.includes('ocean') || text.includes('sea')) return [1, 0];
    if (text.includes('mountain')) return [0, 1];
    if (text.includes('river')) return [0.6, 0.8];
    return [0, 0, 1];
  }

  async function builtIndex() {
    const result = await buildRecallIndex({
      items,
      previousIndex: null,
      modelId: MODEL,
      embedder: new FakeEmbedder({ vectorFor: semanticVector }),
    });
    if (!result.ok) throw new Error('expected success');
    return result.index;
  }

  it('uses vectors when query embedding succeeds (vector-only hit included)', async () => {
    const index = await builtIndex();
    const embedder = new FakeEmbedder({ vectorFor: semanticVector });
    const result = await searchRecall({
      query: 'ocean deep',
      items,
      index,
      modelId: MODEL,
      embedder,
      now: NOW,
    });
    expect(result.usedVectors).toBe(true);
    expect(result.fallbackReason).toBeUndefined();
    expect(result.queryVector).toEqual([1, 0]);
    const sea = result.results.find((hit) => hit.item.id === 'sea');
    expect(sea).toBeDefined();
    expect(sea?.keywordScore).toBe(0);
    expect(sea?.vectorScore).toBeCloseTo(1, 12);
  });

  it('falls back to the keyword oracle when the embedder fails (never throws)', async () => {
    const index = await builtIndex();
    const result = await searchRecall({
      query: 'river quiet',
      items,
      index,
      modelId: MODEL,
      embedder: new FakeEmbedder({ failAll: true }),
      now: NOW,
    });
    expect(result.usedVectors).toBe(false);
    expect(result.fallbackReason).toBe('embedder-failed');
    expect(summarize(result.results)).toEqual(
      summarize(rankRecall('river quiet', items, { now: NOW })),
    );
  });

  it('falls back with specific reasons and skips the embedder when vectors cannot be used', async () => {
    const index = await builtIndex();
    const vectorless = buildCoreRecallIndex(items, { modelId: MODEL });

    const noEmbedder = await searchRecall({ query: 'river', items, index, modelId: MODEL, now: NOW });
    expect(noEmbedder.fallbackReason).toBe('no-embedder');
    expect(summarize(noEmbedder.results)).toEqual(
      summarize(rankRecall('river', items, { now: NOW })),
    );

    const spy = new FakeEmbedder();
    const noIndex = await searchRecall({
      query: 'river',
      items,
      index: null,
      modelId: MODEL,
      embedder: spy,
      now: NOW,
    });
    expect(noIndex.fallbackReason).toBe('no-index');
    expect(spy.callCount).toBe(0);

    const mismatch = await searchRecall({
      query: 'river',
      items,
      index,
      modelId: MODEL_B,
      embedder: spy,
      now: NOW,
    });
    expect(mismatch.fallbackReason).toBe('model-mismatch');
    expect(spy.callCount).toBe(0);

    const missing = await searchRecall({
      query: 'river',
      items,
      index: vectorless,
      modelId: MODEL,
      embedder: spy,
      now: NOW,
    });
    expect(missing.fallbackReason).toBe('missing-vectors');
    expect(spy.callCount).toBe(0);

    const invalid = await searchRecall({
      query: 'river',
      items,
      index,
      modelId: MODEL,
      embedder: { embedTexts: async () => [[]] },
      now: NOW,
    });
    expect(invalid.usedVectors).toBe(false);
    expect(invalid.fallbackReason).toBe('invalid-query-vector');
    expect(summarize(invalid.results)).toEqual(
      summarize(rankRecall('river', items, { now: NOW })),
    );

    const empty = await searchRecall({
      query: '   ',
      items,
      index,
      modelId: MODEL,
      embedder: spy,
      now: NOW,
    });
    expect(empty.results).toEqual([]);
    expect(empty.fallbackReason).toBe('empty-query');
    expect(spy.callCount).toBe(0);
  });

  it('always includes an exact quote via the fallback path', async () => {
    const index = await builtIndex();
    const result = await searchRecall({
      query: 'river runs',
      items,
      index,
      modelId: MODEL,
      embedder: new FakeEmbedder({ failAll: true }),
      now: NOW,
    });
    expect(result.usedVectors).toBe(false);
    const hit = result.results.find((candidate) => candidate.item.id === 'river');
    expect(hit).toBeDefined();
    expect(hit?.exactQuote).toBe(true);
    expect(result.results[0].item.id).toBe('river');
  });
});

describe('resurface wrappers (engine)', () => {
  const NOW_MS = NOW;
  const prefs: ResurfacePreferences = { enabled: true, cadence: 'daily' };
  const pool = [
    makeItem('old', 'alpha saved words', { createdAt: NOW_MS - 30 * DAY_MS }),
    makeItem('hidden', 'secret words', { visibility: 'hidden' }),
    makeItem('deleted', 'deleted words', { deleted: true }),
    makeItem('companion', 'companion words', { companion: true }),
    makeItem('theirs', 'someone elses words', { ownerId: 'other-user' }),
    makeItem('dismissed', 'dismissed words', { createdAt: NOW_MS - 40 * DAY_MS }),
    makeItem('fresh', 'fresh saved words', { createdAt: NOW_MS - 2 * DAY_MS }),
  ];
  const history: ResurfaceHistoryEntry[] = [
    { itemId: 'dismissed', dismissedAt: NOW_MS - DAY_MS },
  ];

  it('selectResurfaceForSlot returns only eligible items plus the generic payload', () => {
    const result = selectResurfaceForSlot({
      items: pool,
      prefs,
      history,
      now: NOW_MS,
      slotId: 'daily:2026-12-17T09:00',
      seed: 42,
      limit: 10,
      currentUserId: 'me',
    });
    const core = selectResurfaceItems(pool, {
      prefs,
      history,
      now: NOW_MS,
      slotId: 'daily:2026-12-17T09:00',
      seed: 42,
      limit: 10,
      currentUserId: 'me',
    });
    expect(result.items.map((item) => item.id)).toEqual(core.map((item) => item.id));
    expect(result.items.map((item) => item.id).sort()).toEqual(['fresh', 'old']);
    expect(result.payload).toEqual(buildResurfacePushPayload());
    const serialized = JSON.stringify(result.payload);
    for (const item of pool) {
      expect(serialized).not.toContain(item.text);
      expect(serialized).not.toContain(`"${item.id}"`);
    }
    expect(result.slotId).toBe('daily:2026-12-17T09:00');
  });

  it('eligibility helpers agree with the core and honour companion opt-in', () => {
    const resolved = resolveResurfacePreferences(prefs);
    for (const item of pool) {
      expect(
        isResurfaceItemEligible(item, {
          prefs,
          history,
          now: NOW_MS,
          currentUserId: 'me',
        }),
      ).toBe(
        coreIsResurfaceEligible(item, {
          prefs: resolved,
          history,
          now: NOW_MS,
          currentUserId: 'me',
        }),
      );
    }
    const eligible = filterResurfaceEligibleItems(pool, {
      prefs,
      history,
      now: NOW_MS,
      currentUserId: 'me',
    });
    expect(eligible.map((item) => item.id)).toEqual(['fresh', 'old']);
    const withCompanion = filterResurfaceEligibleItems(pool, {
      prefs: { ...prefs, includeCompanion: true },
      history,
      now: NOW_MS,
      currentUserId: 'me',
    });
    expect(withCompanion.map((item) => item.id)).toContain('companion');
  });
});

describe('recallItemsFromAnnotations', () => {
  it('maps snake_case records, parses ISO timestamps, and skips unusable rows', () => {
    const items = recallItemsFromAnnotations([
      {
        id: 'h1',
        kind: 'highlight',
        quote: 'quoted passage',
        note_text: 'reader note',
        book_id: 'book-1',
        book_title: 'A Book',
        chapter: 'Chapter 2',
        location: 'p. 12',
        created_at: '2026-01-02T03:04:05.000Z',
        owner_id: 'me',
      },
      { id: 'n1', text: 'a plain note', createdAt: NOW },
      { id: 'bad-kind', kind: 'weird', text: 'still kept', createdAt: NOW },
      { text: 'no id at all' },
      { id: 'empty', text: '   ' },
      { id: 'ghost', text: 'hidden words', hidden: true, createdAt: NOW },
    ]);
    expect(items.map((item) => item.id)).toEqual(['bad-kind', 'ghost', 'h1', 'n1']);
    const highlight = items.find((item) => item.id === 'h1');
    expect(highlight).toMatchObject({
      kind: 'highlight',
      text: 'quoted passage',
      note: 'reader note',
      bookId: 'book-1',
      bookTitle: 'A Book',
      chapter: 'Chapter 2',
      location: 'p. 12',
      ownerId: 'me',
      createdAt: Date.UTC(2026, 0, 2, 3, 4, 5),
    });
    expect(items.find((item) => item.id === 'bad-kind')?.kind).toBe('note');
    expect(items.find((item) => item.id === 'ghost')?.visibility).toBe('hidden');
  });
});

describe('createRecallEngine deps and client integration', () => {
  it('binds embedder/model/batch defaults and the injected clock', async () => {
    const pool = [
      makeItem('a', 'alpha river words', { createdAt: NOW - DAY_MS }),
      makeItem('b', 'beta mountain words', { createdAt: NOW - DAY_MS }),
    ];
    const embedder = new FakeEmbedder();
    const engine = createRecallEngine({
      embedder,
      modelId: MODEL,
      batchSize: 1,
      now: NOW,
    });
    const built = await engine.buildIndex({ items: pool, previousIndex: null });
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error('expected success');
    expect(embedder.callCount).toBe(2); // batchSize 1 from deps
    const searched = await engine.search({
      query: 'river',
      items: pool,
      index: built.index,
    });
    expect(searched.usedVectors).toBe(true);
    expect(searched.modelId).toBe(MODEL);
    const resurfaced = engine.selectResurfaceForSlot({
      items: pool,
      prefs: { enabled: true, cadence: 'daily' },
      now: NOW,
      slotId: 'daily:2026-12-17T09:00',
      limit: 1,
    });
    expect(resurfaced.items).toHaveLength(1);
    expect(resurfaced.payload).toEqual(buildResurfacePushPayload());
  });

  it('accepts a real EmbeddingClient (fake worker) as the engine embedder', async () => {
    type Listener = (event: { data?: unknown; message?: string }) => void;
    class FakeWorker implements EmbeddingWorkerLike {
      private readonly listeners = new Map<string, Set<Listener>>();
      postMessage(message: unknown): void {
        const record = message as Record<string, unknown>;
        if (record.type !== 'embed') return;
        const texts = record.texts as string[];
        const data = {
          id: record.id,
          type: 'result',
          ok: true,
          kind: 'embed',
          vectors: texts.map((text) => [text.length, 1]),
          modelId: record.modelId,
          device: 'wasm',
          dimension: 2,
        };
        for (const listener of Array.from(this.listeners.get('message') ?? [])) {
          listener({ data });
        }
      }
      terminate(): void {}
      addEventListener(type: string, listener: Listener): void {
        const set = this.listeners.get(type) ?? new Set<Listener>();
        set.add(listener);
        this.listeners.set(type, set);
      }
      removeEventListener(type: string, listener: Listener): void {
        this.listeners.get(type)?.delete(listener);
      }
    }
    const client = new EmbeddingClient({ workerFactory: () => new FakeWorker() });
    const embedder: RecallEmbedder = client; // structural compatibility check
    const pool = [makeItem('a', 'alpha words'), makeItem('b', 'beta words')];
    const built = await buildRecallIndex({
      items: pool,
      previousIndex: null,
      modelId: MODEL,
      embedder,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) throw new Error('expected success');
    expect(built.index.entries['a'].vector?.values).toHaveLength(2);
    const searched = await searchRecall({
      query: 'alpha',
      items: pool,
      index: built.index,
      modelId: MODEL,
      embedder,
    });
    expect(searched.usedVectors).toBe(true);
    client.dispose();
  });
});

// --- Property-based tests ---------------------------------------------------

const VOCAB = ['alpha', 'beta', 'gamma', 'delta', 'river', 'quiet', 'notes', 'paris'] as const;
const wordArb = fc.constantFrom(...VOCAB);
const phraseArb = fc
  .array(wordArb, { minLength: 1, maxLength: 4 })
  .map((words) => words.join(' '));

const itemArb: fc.Arbitrary<RecallItem> = fc
  .record({
    id: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'),
    kind: fc.constantFrom(...(['highlight', 'note', 'quote', 'capture', 'transcript'] as const)),
    text: phraseArb,
    note: fc.option(phraseArb, { nil: undefined }),
    createdAt: fc.constant(NOW),
    updatedAt: fc.option(fc.constant(NOW + 1000), { nil: undefined }),
    ownerId: fc.option(fc.constantFrom('me', 'other'), { nil: undefined }),
    visibility: fc.option(
      fc.constantFrom(...(['private', 'shared', 'hidden'] as const)),
      { nil: undefined },
    ),
    deleted: fc.constantFrom(false, false, true),
    tombstoned: fc.constantFrom(false, false, false, true),
    companion: fc.constantFrom(false, false, true),
  })
  .map((raw) => {
    const item: RecallItem = {
      id: raw.id,
      kind: raw.kind,
      text: raw.text,
      createdAt: raw.createdAt,
    };
    if (raw.note !== undefined) item.note = raw.note;
    if (raw.updatedAt !== undefined) item.updatedAt = raw.updatedAt;
    if (raw.ownerId !== undefined) item.ownerId = raw.ownerId;
    if (raw.visibility !== undefined) item.visibility = raw.visibility;
    if (raw.deleted) item.deleted = true;
    if (raw.tombstoned) item.tombstoned = true;
    if (raw.companion) item.companion = true;
    return item;
  });

const itemsArb = fc.uniqueArray(itemArb, {
  selector: (item) => item.id,
  maxLength: 6,
});

const editScenarioArb = itemsArb.chain((before) =>
  fc
    .record({
      decisions: fc.array(fc.constantFrom('keep', 'edit', 'drop'), {
        minLength: before.length,
        maxLength: before.length,
      }),
      additions: fc.uniqueArray(itemArb, { selector: (item) => item.id, maxLength: 3 }),
    })
    .map(({ decisions, additions }) => {
      const beforeIds = new Set(before.map((item) => item.id));
      const after: RecallItem[] = before.flatMap((item, index) => {
        const decision = decisions[index] ?? 'keep';
        if (decision === 'drop') return [];
        if (decision === 'edit') {
          return [{ ...item, text: `${item.text} changed`, updatedAt: NOW + 1000 }];
        }
        return [item];
      });
      for (const addition of additions) {
        if (!beforeIds.has(addition.id)) after.push(addition);
      }
      return { before, after };
    }),
);

describe('recallEngine properties', () => {
  it('incremental index equals rebuild; only stale texts embed; reused vectors preserved', async () => {
    await fc.assert(
      fc.asyncProperty(editScenarioArb, async ({ before, after }) => {
        const first = await buildRecallIndex({
          items: before,
          previousIndex: null,
          modelId: MODEL,
          embedder: new FakeEmbedder(),
        });
        if (!first.ok) throw new Error('first build failed');
        const snapshot = JSON.stringify(first.index);

        const incrementalEmbedder = new FakeEmbedder();
        const incremental = await buildRecallIndex({
          items: after,
          previousIndex: first.index,
          modelId: MODEL,
          embedder: incrementalEmbedder,
        });
        if (!incremental.ok) throw new Error('incremental build failed');

        const rebuilt = await buildRecallIndex({
          items: after,
          previousIndex: null,
          modelId: MODEL,
          embedder: new FakeEmbedder(),
        });
        if (!rebuilt.ok) throw new Error('rebuild failed');
        expect(indexContent(incremental.index)).toEqual(indexContent(rebuilt.index));

        const reusableHashes = new Set(
          Object.values(first.index.entries)
            .filter((entry) => entry.modelId === MODEL && entry.hasVector && entry.vector)
            .map((entry) => entry.contentHash),
        );
        const expectedTexts = [
          ...new Set(
            desiredRecallItems(after)
              .filter(
                (item) =>
                  !reusableHashes.has(computeRecallContentHash(item.text, item.note)),
              )
              .map((item) => recallItemEmbedText(item)),
          ),
        ].sort();
        expect([...incrementalEmbedder.embeddedTexts].sort()).toEqual(expectedTexts);

        // Unchanged items keep their exact stored vector values.
        for (const item of desiredRecallItems(after)) {
          const previousEntry = first.index.entries[item.id];
          const nextEntry = incremental.index.entries[item.id];
          if (
            previousEntry?.hasVector &&
            nextEntry?.hasVector &&
            previousEntry.contentHash === computeRecallContentHash(item.text, item.note)
          ) {
            expect(nextEntry.vector?.values).toEqual(previousEntry.vector?.values);
          }
        }
        expect(JSON.stringify(first.index)).toBe(snapshot);
        return true;
      }),
      PBT_OPTIONS,
    );
  });

  it('failed or cancelled builds leave the active index identical', async () => {
    await fc.assert(
      fc.asyncProperty(
        editScenarioArb,
        fc.constantFrom('fail', 'preabort', 'abort-mid'),
        async ({ before, after }, mode) => {
          const first = await buildRecallIndex({
            items: before,
            previousIndex: null,
            modelId: MODEL,
            embedder: new FakeEmbedder(),
          });
          if (!first.ok) throw new Error('first build failed');
          const snapshot = JSON.stringify(first.index);

          const controller = new AbortController();
          if (mode === 'preabort') controller.abort();
          const embedder = new FakeEmbedder({
            failAll: mode === 'fail',
            onCall: mode === 'abort-mid' ? () => controller.abort() : undefined,
          });
          const result = await buildRecallIndex({
            items: after,
            previousIndex: first.index,
            modelId: MODEL,
            embedder,
            signal: controller.signal,
          });

          if (mode === 'preabort') {
            expect(result.ok).toBe(false);
            if (!result.ok) expect(result.error.code).toBe('cancelled');
          } else if (embedder.callCount > 0) {
            expect(result.ok).toBe(false);
            if (!result.ok) {
              expect(result.error.code).toBe(mode === 'fail' ? 'embedder-failed' : 'cancelled');
            }
          } else {
            // Nothing needed embedding, so even a failing embedder is never called.
            expect(result.ok).toBe(true);
          }
          if (!result.ok) expect(result.index).toBe(first.index);
          expect(JSON.stringify(first.index)).toBe(snapshot);
          return true;
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('a model change re-embeds every desired item exactly once per unique text', async () => {
    await fc.assert(
      fc.asyncProperty(itemsArb, async (items) => {
        const first = await buildRecallIndex({
          items,
          previousIndex: null,
          modelId: MODEL,
          embedder: new FakeEmbedder(),
        });
        if (!first.ok) throw new Error('first build failed');
        const embedder = new FakeEmbedder();
        const switched = await buildRecallIndex({
          items,
          previousIndex: first.index,
          modelId: MODEL_B,
          embedder,
        });
        if (!switched.ok) throw new Error('switched build failed');
        const expected = [
          ...new Set(desiredRecallItems(items).map((item) => recallItemEmbedText(item))),
        ].sort();
        expect([...embedder.embeddedTexts].sort()).toEqual(expected);
        for (const entry of Object.values(switched.index.entries)) {
          expect(entry.modelId).toBe(MODEL_B);
          expect(entry.vector?.modelId).toBe(MODEL_B);
        }
        const fresh = await buildRecallIndex({
          items,
          previousIndex: null,
          modelId: MODEL_B,
          embedder: new FakeEmbedder(),
        });
        if (!fresh.ok) throw new Error('fresh build failed');
        expect(indexContent(switched.index)).toEqual(indexContent(fresh.index));
        return true;
      }),
      PBT_OPTIONS,
    );
  });

  it('search fallback results always equal the core keyword-only oracle', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          items: itemsArb,
          query: phraseArb,
          mode: fc.constantFrom('fail', 'no-embedder', 'no-index', 'missing-vectors'),
          limit: fc.integer({ min: 0, max: 10 }),
          now: fc.constantFrom(undefined, NOW, NOW + 30 * DAY_MS),
        }),
        async ({ items, query, mode, limit, now }) => {
          const built = await buildRecallIndex({
            items,
            previousIndex: null,
            modelId: MODEL,
            embedder: new FakeEmbedder(),
          });
          if (!built.ok) throw new Error('build failed');
          const coreIndex = buildCoreRecallIndex(items, { modelId: MODEL });

          const searchEmbedder = new FakeEmbedder({ failAll: mode === 'fail' });
          const index =
            mode === 'no-index' ? null : mode === 'missing-vectors' ? coreIndex : built.index;
          const result = await searchRecall({
            query,
            items,
            index,
            modelId: MODEL,
            embedder: mode === 'no-embedder' ? undefined : searchEmbedder,
            limit,
            now,
          });
          expect(result.usedVectors).toBe(false);

          const desiredIds = new Set(
            dedupeRecallItems(items)
              .filter((item) => isVisibleRecallItem(item))
              .map((item) => item.id),
          );
          const hasUsable = vectorsFromRecallIndex(index, MODEL).some((vector) =>
            desiredIds.has(vector.itemId),
          );
          const expectedReason =
            mode === 'no-index'
              ? 'no-index'
              : !hasUsable
                ? 'missing-vectors'
                : mode === 'no-embedder'
                  ? 'no-embedder'
                  : 'embedder-failed';
          expect(result.fallbackReason).toBe(expectedReason);
          if (mode === 'no-index' || mode === 'missing-vectors') {
            expect(searchEmbedder.callCount).toBe(0);
          }
          expect(summarize(result.results)).toEqual(
            summarize(rankRecall(query, items, { now, limit })),
          );
          return true;
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('an exact quote is always included through the fallback path', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          queryWords: fc.array(wordArb, { minLength: 1, maxLength: 3 }),
          prefix: phraseArb,
          suffix: phraseArb,
          others: itemsArb,
        }),
        async ({ queryWords, prefix, suffix, others }) => {
          const query = queryWords.join(' ');
          const target: RecallItem = {
            id: 'target',
            kind: 'highlight',
            text: `${prefix} ${query} ${suffix}`,
            createdAt: NOW,
          };
          const items = [target, ...others.filter((item) => item.id !== 'target')];
          const built = await buildRecallIndex({
            items,
            previousIndex: null,
            modelId: MODEL,
            embedder: new FakeEmbedder(),
          });
          if (!built.ok) throw new Error('build failed');
          const result = await searchRecall({
            query,
            items,
            index: built.index,
            modelId: MODEL,
            embedder: new FakeEmbedder({ failAll: true }),
            now: NOW,
          });
          expect(result.usedVectors).toBe(false);
          const hit = result.results.find((candidate) => candidate.item.id === 'target');
          expect(hit).toBeDefined();
          expect(hit?.exactQuote).toBe(true);
          return true;
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('batch splitting and input order never change index content or embedded texts', async () => {
    await fc.assert(
      fc.asyncProperty(itemsArb, async (items) => {
        const embedderA = new FakeEmbedder();
        const a = await buildRecallIndex({
          items,
          previousIndex: null,
          modelId: MODEL,
          embedder: embedderA,
          batchSize: 1,
        });
        const embedderB = new FakeEmbedder();
        const b = await buildRecallIndex({
          items: [...items].reverse(),
          previousIndex: null,
          modelId: MODEL,
          embedder: embedderB,
          batchSize: 100,
        });
        const embedderC = new FakeEmbedder();
        const c = await buildRecallIndex({
          items: [...items].reverse(),
          previousIndex: null,
          modelId: MODEL,
          embedder: embedderC,
          batchSize: 2,
        });
        if (!a.ok || !b.ok || !c.ok) throw new Error('build failed');
        expect(indexContent(b.index)).toEqual(indexContent(a.index));
        expect(indexContent(c.index)).toEqual(indexContent(a.index));
        expect([...embedderB.embeddedTexts].sort()).toEqual(
          [...embedderA.embeddedTexts].sort(),
        );
        expect([...embedderC.embeddedTexts].sort()).toEqual(
          [...embedderA.embeddedTexts].sort(),
        );
        return true;
      }),
      PBT_OPTIONS,
    );
  });

  it('newly embedded vectors are L2-normalized with direction preserved (precision roundtrip)', async () => {
    await fc.assert(
      fc.asyncProperty(
        itemsArb,
        fc.integer({ min: 1, max: 1000 }),
        async (items, scale) => {
          const rawFor = (text: string): number[] =>
            defaultVector(text).map((value) => value * scale);
          const built = await buildRecallIndex({
            items,
            previousIndex: null,
            modelId: MODEL,
            embedder: new FakeEmbedder({ vectorFor: rawFor }),
          });
          if (!built.ok) throw new Error('build failed');
          for (const item of desiredRecallItems(items)) {
            const stored = built.index.entries[item.id]?.vector?.values;
            expect(stored).toBeDefined();
            if (!stored) continue;
            const norm = Math.sqrt(stored.reduce((sum, value) => sum + value * value, 0));
            expect(norm).toBeCloseTo(1, 9);
            expect(cosineSimilarity(stored, rawFor(recallItemEmbedText(item)))).toBeCloseTo(
              1,
              9,
            );
          }
          return true;
        },
      ),
      PBT_OPTIONS,
    );
  });

  it('resurface wrapper returns only core-eligible items and a generic payload', () => {
    fc.assert(
      fc.property(
        fc.record({
          items: itemsArb,
          actions: fc.array(
            fc.constantFrom('none', 'dismissed', 'snoozed', 'seen-recent'),
            { maxLength: 6 },
          ),
          includeCompanion: fc.boolean(),
          seed: fc.integer(),
        }),
        ({ items, actions, includeCompanion, seed }) => {
          const history: ResurfaceHistoryEntry[] = items.flatMap(
            (item, index): ResurfaceHistoryEntry[] => {
            const action = actions[index] ?? 'none';
            if (action === 'dismissed') return [{ itemId: item.id, dismissedAt: NOW - DAY_MS }];
            if (action === 'snoozed') return [{ itemId: item.id, snoozedUntil: NOW + DAY_MS }];
            if (action === 'seen-recent') return [{ itemId: item.id, lastSeenAt: NOW - DAY_MS }];
            return [];
            },
          );
          const prefs: ResurfacePreferences = {
            enabled: true,
            cadence: 'daily',
            includeCompanion,
          };
          const options = {
            prefs,
            history,
            now: NOW,
            slotId: 'daily:property',
            seed,
            limit: 3,
            currentUserId: 'me',
          };
          const result = selectResurfaceForSlot({ items, ...options });
          expect(result.items.map((item) => item.id)).toEqual(
            selectResurfaceItems(items, options).map((item) => item.id),
          );
          const resolved = resolveResurfacePreferences(prefs);
          for (const item of result.items) {
            expect(
              coreIsResurfaceEligible(item, {
                prefs: resolved,
                history,
                now: NOW,
                currentUserId: 'me',
              }),
            ).toBe(true);
          }
          expect(result.payload).toEqual(buildResurfacePushPayload());
          const serialized = JSON.stringify(result.payload);
          for (const item of items) {
            expect(serialized).not.toContain(`"${item.id}"`);
          }
        },
      ),
      PBT_OPTIONS,
    );
  });
});