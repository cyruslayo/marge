/**
 * Local persistence for the derived recall embedding index.
 *
 * The index is a rebuildable cache, never a source of truth: it lives in
 * IndexedDB under a versioned namespace, is validated on load, and any
 * corruption, version/model mismatch, quota failure, or private-mode
 * error degrades to "no index" (keyword search keeps working and the
 * index rebuilds incrementally from the previous generation when one
 * survived). Nothing here throws to callers.
 */

import {
  RECALL_INDEX_CONFIG,
  type RecallIndex,
  type RecallIndexEntry,
} from '../core/recall/indexLifecycle';

export const RECALL_INDEX_DB_NAME = 'marge-recall-index';
export const RECALL_INDEX_STORE_NAME = 'indexes';
export const RECALL_INDEX_STORE_VERSION = 1;
export const RECALL_INDEX_KEY = 'v1';

export interface RecallIndexStorageAdapter {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

interface StoredRecallIndexPayload {
  version: number;
  indexVersion: number;
  modelId: string;
  savedAt: number;
  index: RecallIndex;
}

export interface RecallIndexStore {
  load(modelId?: string): Promise<RecallIndex | null>;
  save(index: RecallIndex): Promise<boolean>;
  clear(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidVector(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  if (typeof value.itemId !== 'string' || typeof value.modelId !== 'string') return false;
  const values = value.values;
  return (
    Array.isArray(values) &&
    values.every((component) => typeof component === 'number' && Number.isFinite(component))
  );
}

function isValidEntry(key: string, value: unknown): value is RecallIndexEntry {
  if (!isRecord(value)) return false;
  if (value.itemId !== key) return false;
  if (typeof value.modelId !== 'string' || typeof value.contentHash !== 'string') return false;
  if (typeof value.hasVector !== 'boolean') return false;
  if (value.dimension !== undefined && (!Number.isInteger(value.dimension) || (value.dimension as number) < 0)) {
    return false;
  }
  if (!('vector' in value) || !isValidVector(value.vector)) return false;
  if (value.hasVector && !isRecord(value.vector)) return false;
  if (!value.hasVector && value.vector !== null) return false;
  if (isRecord(value.vector)) {
    const dimension = value.dimension;
    const values = value.vector.values as unknown[];
    if (dimension !== undefined && values.length !== dimension) return false;
  }
  return true;
}

/** Validate an unknown stored payload into a RecallIndex, or null when unusable. */
export function validateStoredRecallIndex(value: unknown, expectedModelId?: string): RecallIndex | null {
  if (!isRecord(value)) return null;
  if (value.version !== RECALL_INDEX_STORE_VERSION) return null;
  if (value.indexVersion !== RECALL_INDEX_CONFIG.version) return null;
  const index = value.index;
  if (!isRecord(index)) return null;
  if (typeof index.modelId !== 'string' || index.modelId === '') return null;
  if (expectedModelId !== undefined && index.modelId !== expectedModelId) return null;
  if (typeof value.modelId === 'string' && value.modelId !== index.modelId) return null;
  if (!Number.isInteger(index.generation) || (index.generation as number) < 0) return null;
  if (!isRecord(index.entries)) return null;

  const entries = Object.create(null) as Record<string, RecallIndexEntry>;
  for (const [itemId, entry] of Object.entries(index.entries)) {
    if (!isValidEntry(itemId, entry)) return null;
    const vector = entry.vector
      ? {
          itemId: entry.vector.itemId,
          modelId: entry.vector.modelId,
          values: [...entry.vector.values],
        }
      : null;
    entries[itemId] = {
      itemId: entry.itemId,
      modelId: entry.modelId,
      contentHash: entry.contentHash,
      hasVector: entry.hasVector,
      ...(entry.dimension !== undefined ? { dimension: entry.dimension } : {}),
      vector,
    };
  }
  return { generation: index.generation as number, modelId: index.modelId, entries };
}

function serializeIndex(index: RecallIndex): StoredRecallIndexPayload {
  // JSON round-trip normalizes null-prototype entry records for IndexedDB.
  const plain = JSON.parse(JSON.stringify(index)) as RecallIndex;
  return {
    version: RECALL_INDEX_STORE_VERSION,
    indexVersion: RECALL_INDEX_CONFIG.version,
    modelId: index.modelId,
    savedAt: Date.now(),
    index: plain,
  };
}

/** In-memory adapter for tests and non-IndexedDB environments. */
export function createMemoryRecallIndexAdapter(
  initial?: Record<string, unknown>
): RecallIndexStorageAdapter & { dump(): Record<string, unknown> } {
  const data: Record<string, unknown> = { ...(initial ?? {}) };
  return {
    async get(key) {
      return key in data ? structuredCloneSafe(data[key]) : undefined;
    },
    async set(key, value) {
      data[key] = structuredCloneSafe(value);
    },
    async delete(key) {
      delete data[key];
    },
    dump() {
      return { ...data };
    },
  };
}

function structuredCloneSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
}

// Minimal IndexedDB surface used here (happy-dom / SSR may lack it entirely).
interface IdbRequest<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onupgradeneeded?: (() => void) | null;
}
interface IdbObjectStore {
  get(key: string): IdbRequest<unknown>;
  put(value: unknown, key: string): IdbRequest<unknown>;
  delete(key: string): IdbRequest<unknown>;
}
interface IdbDatabase {
  transaction(storeName: string, mode: string): {
    objectStore(name: string): IdbObjectStore;
  };
  createObjectStore(name: string): IdbObjectStore;
  close(): void;
}
interface IdbFactory {
  open(name: string, version: number): IdbRequest<IdbDatabase>;
}

function idbFactory(): IdbFactory | null {
  try {
    const factory = (globalThis as { indexedDB?: IdbFactory }).indexedDB;
    return factory && typeof factory.open === 'function' ? factory : null;
  } catch {
    return null;
  }
}

function requestToPromise<T>(request: IdbRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export function createIndexedDbRecallIndexAdapter(): RecallIndexStorageAdapter {
  let dbPromise: Promise<IdbDatabase> | null = null;

  function openDb(): Promise<IdbDatabase> {
    if (dbPromise) return dbPromise;
    const factory = idbFactory();
    if (!factory) return Promise.reject(new Error('IndexedDB unavailable'));
    dbPromise = new Promise<IdbDatabase>((resolve, reject) => {
      const request = factory.open(RECALL_INDEX_DB_NAME, RECALL_INDEX_STORE_VERSION);
      request.onupgradeneeded = () => {
        try {
          request.result.createObjectStore(RECALL_INDEX_STORE_NAME);
        } catch {
          // Store already exists.
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    }).catch((err: unknown) => {
      dbPromise = null;
      throw err;
    });
    return dbPromise;
  }

  async function withStore<T>(
    mode: string,
    run: (store: IdbObjectStore) => Promise<T>
  ): Promise<T> {
    const db = await openDb();
    return run(db.transaction(RECALL_INDEX_STORE_NAME, mode).objectStore(RECALL_INDEX_STORE_NAME));
  }

  return {
    async get(key) {
      return withStore('readonly', (store) => requestToPromise(store.get(key)));
    },
    async set(key, value) {
      await withStore('readwrite', (store) => requestToPromise(store.put(value, key)));
    },
    async delete(key) {
      await withStore('readwrite', (store) => requestToPromise(store.delete(key)));
    },
  };
}

export function createRecallIndexStore(
  adapter: RecallIndexStorageAdapter = createIndexedDbRecallIndexAdapter()
): RecallIndexStore {
  return {
    async load(expectedModelId?: string) {
      try {
        const raw = await adapter.get(RECALL_INDEX_KEY);
        if (raw === undefined || raw === null) return null;
        const validated = validateStoredRecallIndex(raw, expectedModelId);
        if (!validated) {
          await adapter.delete(RECALL_INDEX_KEY).catch(() => undefined);
          return null;
        }
        return validated;
      } catch {
        return null;
      }
    },
    async save(index) {
      try {
        await adapter.set(RECALL_INDEX_KEY, serializeIndex(index));
        return true;
      } catch {
        return false;
      }
    },
    async clear() {
      try {
        await adapter.delete(RECALL_INDEX_KEY);
      } catch {
        // Cache clear is best-effort.
      }
    },
  };
}

export const defaultRecallIndexStore: RecallIndexStore = createRecallIndexStore();