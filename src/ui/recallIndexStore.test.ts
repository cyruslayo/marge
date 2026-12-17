import { describe, expect, it } from 'vitest';
import type { RecallIndex } from '../core/recall/indexLifecycle';
import {
  RECALL_INDEX_KEY,
  createMemoryRecallIndexAdapter,
  createRecallIndexStore,
  validateStoredRecallIndex,
  type RecallIndexStorageAdapter,
} from './recallIndexStore';

function sampleIndex(modelId = 'model-a'): RecallIndex {
  const entries = Object.create(null) as Record<string, RecallIndex['entries'][string]>;
  entries['item-1'] = {
    itemId: 'item-1',
    modelId,
    contentHash: 'abc123',
    hasVector: true,
    dimension: 3,
    vector: { itemId: 'item-1', modelId, values: [0.1, 0.2, 0.3] },
  };
  entries['item-2'] = {
    itemId: 'item-2',
    modelId,
    contentHash: 'def456',
    hasVector: false,
    vector: null,
  };
  return { generation: 4, modelId, entries };
}

describe('recall index store', () => {
  it('round-trips a saved index', async () => {
    const adapter = createMemoryRecallIndexAdapter();
    const store = createRecallIndexStore(adapter);
    const index = sampleIndex();
    expect(await store.save(index)).toBe(true);
    const loaded = await store.load('model-a');
    expect(loaded?.generation).toBe(4);
    expect(loaded?.entries['item-1']?.vector?.values).toEqual([0.1, 0.2, 0.3]);
    expect(loaded?.entries['item-2']?.hasVector).toBe(false);
  });

  it('clears and returns null on model mismatch', async () => {
    const adapter = createMemoryRecallIndexAdapter();
    const store = createRecallIndexStore(adapter);
    await store.save(sampleIndex('model-a'));
    expect(await store.load('model-b')).toBeNull();
    expect(adapter.dump()[RECALL_INDEX_KEY]).toBeUndefined();
  });

  it('treats corruption as no index and clears it', async () => {
    const adapter = createMemoryRecallIndexAdapter({
      [RECALL_INDEX_KEY]: { version: 1, indexVersion: 1, modelId: 'model-a', index: { generation: 'nope' } },
    });
    const store = createRecallIndexStore(adapter);
    expect(await store.load()).toBeNull();
    expect(adapter.dump()[RECALL_INDEX_KEY]).toBeUndefined();
    expect(validateStoredRecallIndex({ garbage: true })).toBeNull();
    expect(validateStoredRecallIndex(null)).toBeNull();
  });

  it('treats version mismatch as no index', async () => {
    const adapter = createMemoryRecallIndexAdapter();
    const store = createRecallIndexStore(adapter);
    await store.save(sampleIndex());
    const raw = adapter.dump()[RECALL_INDEX_KEY] as Record<string, unknown>;
    await adapter.set(RECALL_INDEX_KEY, { ...raw, version: 999 });
    expect(await store.load()).toBeNull();
  });

  it('swallows quota/private-mode save failures', async () => {
    const failing: RecallIndexStorageAdapter = {
      async get() { return undefined; },
      async set() { throw new Error('QuotaExceededError'); },
      async delete() { throw new Error('denied'); },
    };
    const store = createRecallIndexStore(failing);
    expect(await store.save(sampleIndex())).toBe(false);
    expect(await store.load()).toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it('validates vector shapes', () => {
    const payload = {
      version: 1,
      indexVersion: 1,
      modelId: 'model-a',
      savedAt: 1,
      index: {
        generation: 1,
        modelId: 'model-a',
        entries: {
          x: { itemId: 'x', modelId: 'model-a', contentHash: 'h', hasVector: true, vector: { itemId: 'x', modelId: 'model-a', values: [Number.NaN] } },
        },
      },
    };
    expect(validateStoredRecallIndex(payload)).toBeNull();
  });
});