/**
 * On-device embedding worker (Transformers.js feature extraction).
 *
 * Protocol (see `embeddingClient.ts` for the main-thread side):
 *
 * Requests (client -> worker), each with a string `id`:
 * - `{ id, type: 'embed', texts, modelId?, device? }`
 * - `{ id, type: 'init', modelId?, device? }` — load the pipeline only.
 * - `{ id, type: 'reset' }` — drop cached pipelines (in-flight work is not
 *   aborted; ONNX inference cannot be interrupted once started).
 * - `{ id, type: 'cancel', targetId }` — cooperatively cancel `targetId`;
 *   takes effect at the next checkpoint (after load / after inference).
 *
 * Responses (worker -> client):
 * - `{ id, type: 'progress', progress: { phase, percent?, status?, file? } }`
 *   forwarded while a model downloads/loads. `phase` is one of
 *   `loading-model`, `downloading-model`, `device-fallback`, `embedding`,
 *   `ready`.
 * - `{ id, type: 'result', ok: true, kind, vectors?, modelId, device,
 *   dimension? }` — `vectors` are mean-pooled, L2-normalized `number[][]`.
 * - `{ id, type: 'result', ok: false, kind?, error, code? }` — always sent
 *   for a request that fails validation or inference, so no caller is left
 *   waiting silently. Unknown message types also get an error result.
 *
 * Model behaviour: the default model is `Xenova/all-MiniLM-L6-v2`
 * (384 dimensions, quantized `q8` ONNX weights, roughly tens of MB).
 * Transformers.js downloads it from the Hugging Face hub on first use and
 * caches it in the browser cache storage afterwards, so first use requires
 * network access (and, in the UI, explicit user consent to the download).
 * `env.allowLocalModels` is disabled, matching `whisper.worker.ts`.
 * Device preference defaults to `wasm`; `webgpu` (and `auto` when WebGPU is
 * present) falls back to `wasm` automatically if pipeline creation on the
 * preferred device fails.
 */

import { hfFetch } from './hfFetch';

export type EmbeddingDevicePreference = 'wasm' | 'webgpu' | 'auto';
export type EmbeddingDevice = 'wasm' | 'webgpu';

/** Default embedding model: small, well-known, 384-dimensional. */
export const DEFAULT_EMBEDDING_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
/** Output dimension of {@link DEFAULT_EMBEDDING_MODEL_ID}. Custom models differ. */
export const DEFAULT_EMBEDDING_DIMENSION = 384;
/** Maximum texts accepted in a single `embed` request. */
export const MAX_EMBEDDING_TEXTS = 512;
/** Maximum characters accepted per text (the model truncates far earlier). */
export const MAX_EMBEDDING_TEXT_CHARS = 100_000;

export interface EmbeddingProgressInfo {
  phase:
    | 'loading-model'
    | 'downloading-model'
    | 'device-fallback'
    | 'embedding'
    | 'ready';
  /** Download progress 0-100 when the underlying library reports it. */
  percent?: number;
  status?: string;
  file?: string;
  loaded?: number;
  total?: number;
  modelId?: string;
  device?: string;
}

export interface EmbedMessage {
  id: string;
  type: 'embed';
  texts: string[];
  modelId?: string;
  device?: EmbeddingDevicePreference;
}

export interface InitMessage {
  id: string;
  type: 'init';
  modelId?: string;
  device?: EmbeddingDevicePreference;
}

export interface ResetMessage {
  id: string;
  type: 'reset';
}

export interface CancelMessage {
  id: string;
  type: 'cancel';
  targetId: string;
}

export type EmbeddingWorkerRequestMessage =
  | EmbedMessage
  | InitMessage
  | ResetMessage
  | CancelMessage;

export type EmbeddingWorkerResponseMessage =
  | { id: string | null; type: 'progress'; progress: EmbeddingProgressInfo }
  | {
      id: string | null;
      type: 'result';
      ok: boolean;
      kind?: string;
      vectors?: number[][];
      modelId?: string;
      device?: string;
      dimension?: number;
      error?: string;
      code?: string;
    };

/** A feature extractor: texts in, a tensor-like object out. */
export type FeatureExtractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: boolean },
) => Promise<unknown>;

export interface EmbeddingPipelineLoadOptions {
  modelId: string;
  device: EmbeddingDevice;
  dtype: 'q8';
  progress: (info: unknown) => void;
}

/** Injected pipeline factory (tests substitute a fake; no real download). */
export type EmbeddingPipelineLoader = (
  options: EmbeddingPipelineLoadOptions,
) => Promise<FeatureExtractor>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/**
 * Map a Transformers.js `progress_callback` payload (whose shape varies by
 * version/phase) onto our stable progress shape. Unknown shapes degrade to
 * `{ phase: 'loading-model' }` rather than throwing.
 */
export function mapTransformersProgress(info: unknown): EmbeddingProgressInfo {
  if (!isRecord(info)) return { phase: 'loading-model' };
  const status = typeof info.status === 'string' ? info.status : undefined;
  const file = typeof info.file === 'string' ? info.file : undefined;
  const loaded = finiteNumber(info.loaded);
  const total = finiteNumber(info.total);
  let percent = finiteNumber(info.progress);
  if (percent !== undefined) percent = clampPercent(percent);
  if (
    percent === undefined &&
    loaded !== undefined &&
    total !== undefined &&
    total > 0
  ) {
    percent = clampPercent((loaded / total) * 100);
  }
  let phase: EmbeddingProgressInfo['phase'] = 'loading-model';
  if (status === 'ready') {
    phase = 'ready';
    if (percent === undefined) percent = 100;
  } else if (
    status === 'downloading' ||
    status === 'progress' ||
    status === 'downloaded' ||
    status === 'done'
  ) {
    phase = 'downloading-model';
    if ((status === 'downloaded' || status === 'done') && percent === undefined) {
      percent = 100;
    }
  }
  return {
    phase,
    ...(percent !== undefined ? { percent } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(file !== undefined ? { file } : {}),
    ...(loaded !== undefined ? { loaded } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

/** Devices to try, in order, for a preference. WebGPU always falls back to wasm. */
export function devicesToTry(
  preference: EmbeddingDevicePreference,
  hasWebGpu: boolean,
): EmbeddingDevice[] {
  if (preference === 'webgpu') return ['webgpu', 'wasm'];
  if (preference === 'auto') return hasWebGpu ? ['webgpu', 'wasm'] : ['wasm'];
  return ['wasm'];
}

/** L2-normalize a copy of `values`; a zero vector stays zero. Inputs must be finite. */
export function l2Normalize(values: readonly number[]): number[] {
  let normSq = 0;
  for (const value of values) normSq += value * value;
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) return [...values];
  return values.map((value) => value / norm);
}

function toFiniteRow(values: unknown, what: string): number[] {
  if (!Array.isArray(values) && !(values instanceof Float32Array)) {
    // Accept any array-like of numbers defensively (fake extractors in tests).
    if (
      !values ||
      typeof values !== 'object' ||
      !('length' in (values as object)) ||
      typeof (values as ArrayLike<unknown>)[0] === 'undefined' ||
      typeof (values as ArrayLike<unknown>)[0] !== 'number'
    ) {
      throw new Error(`Invalid embedding ${what}: expected an array of numbers`);
    }
  }
  const row = Array.from(values as ArrayLike<number>);
  if (row.length === 0) throw new Error(`Invalid embedding ${what}: empty vector`);
  for (const value of row) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid embedding ${what}: non-finite component`);
    }
  }
  return row;
}

/**
 * Convert a feature-extraction output into `number[][]` (one row per text).
 * Handles the Transformers.js Tensor shape (`{ dims, data }`), a
 * `tolist()`-style nested array, and plain nested arrays. Throws on any
 * shape/length/finite mismatch instead of guessing.
 */
export function tensorToVectors(output: unknown, expectedCount: number): number[][] {
  if (!Number.isInteger(expectedCount) || expectedCount <= 0) {
    throw new Error('Invalid embedding count: expected a positive integer');
  }
  if (Array.isArray(output)) {
    if (output.length !== expectedCount) {
      throw new Error(
        `Invalid embedding output: expected ${expectedCount} rows, got ${output.length}`,
      );
    }
    const rows = output.map((row, index) => toFiniteRow(row, `row ${index}`));
    const dimension = rows[0].length;
    for (const row of rows) {
      if (row.length !== dimension) {
        throw new Error('Invalid embedding output: inconsistent dimensions');
      }
    }
    return rows;
  }
  if (isRecord(output)) {
    const dims = output.dims;
    const data = output.data;
    if (Array.isArray(dims) && data !== null && typeof data === 'object' && 'length' in data) {
      const flat = Array.from(data as ArrayLike<number>);
      for (const value of flat) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new Error('Invalid embedding output: non-finite component');
        }
      }
      if (dims.length === 2) {
        const [count, dimension] = dims;
        if (
          typeof count !== 'number' ||
          typeof dimension !== 'number' ||
          !Number.isInteger(count) ||
          !Number.isInteger(dimension) ||
          count <= 0 ||
          dimension <= 0
        ) {
          throw new Error('Invalid embedding output: bad tensor dims');
        }
        if (count !== expectedCount) {
          throw new Error(
            `Invalid embedding output: expected ${expectedCount} rows, got ${count}`,
          );
        }
        if (flat.length !== count * dimension) {
          throw new Error('Invalid embedding output: data length does not match dims');
        }
        const rows: number[][] = [];
        for (let i = 0; i < count; i++) {
          rows.push(flat.slice(i * dimension, (i + 1) * dimension));
        }
        return rows;
      }
      if (dims.length === 1) {
        const [dimension] = dims;
        if (expectedCount === 1 && dimension === flat.length && dimension > 0) {
          return [flat];
        }
        throw new Error('Invalid embedding output: 1-D tensor for a batch request');
      }
      throw new Error('Invalid embedding output: unsupported tensor rank');
    }
    if (typeof output.tolist === 'function') {
      return tensorToVectors(output.tolist(), expectedCount);
    }
  }
  throw new Error('Invalid embedding output: unrecognized extractor result');
}

async function defaultLoadPipeline(
  options: EmbeddingPipelineLoadOptions,
): Promise<FeatureExtractor> {
  const { pipeline, env } = await import('@huggingface/transformers');
  env.allowLocalModels = false;
  env.fetch = hfFetch;
  const extractor = await pipeline('feature-extraction', options.modelId, {
    dtype: options.dtype,
    device: options.device,
    progress_callback: (info: unknown) => options.progress(info),
  });
  const call = extractor as unknown as FeatureExtractor;
  return (texts, callOptions) => call(texts, callOptions);
}

export interface EmbeddingWorkerHandlerDeps {
  loadPipeline?: EmbeddingPipelineLoader;
  hasWebGpu?: boolean;
  defaultModelId?: string;
}

export interface EmbeddingWorkerHandler {
  handleMessage(data: unknown): Promise<void>;
}

type ProgressListener = (progress: EmbeddingProgressInfo) => void;

interface CacheEntry {
  promise: Promise<{ extractor: FeatureExtractor; device: EmbeddingDevice }>;
  listeners: Set<ProgressListener>;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function detectWebGpu(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in (navigator as unknown as Record<string, unknown>)
  );
}

/**
 * Create the worker-side message handler. Pure of globals: the caller wires
 * `postMessage` in (the registration at the bottom of this file, or a test
 * capture array), and pipeline loading is injectable via `deps.loadPipeline`.
 */
export function createEmbeddingWorkerHandler(
  post: (message: EmbeddingWorkerResponseMessage) => void,
  deps: EmbeddingWorkerHandlerDeps = {},
): EmbeddingWorkerHandler {
  const loader = deps.loadPipeline ?? defaultLoadPipeline;
  const hasWebGpu = deps.hasWebGpu ?? detectWebGpu();
  const defaultModelId = deps.defaultModelId ?? DEFAULT_EMBEDDING_MODEL_ID;
  const cache = new Map<string, CacheEntry>();
  const cancelled = new Set<string>();

  function broadcast(entry: CacheEntry, progress: EmbeddingProgressInfo): void {
    for (const listener of Array.from(entry.listeners)) {
      try {
        listener(progress);
      } catch {
        // A broken listener must not break model loading for other waiters.
      }
    }
  }

  async function loadWithFallback(
    modelId: string,
    preference: EmbeddingDevicePreference,
    entry: CacheEntry,
  ): Promise<{ extractor: FeatureExtractor; device: EmbeddingDevice }> {
    const devices = devicesToTry(preference, hasWebGpu);
    let lastError: unknown;
    for (let i = 0; i < devices.length; i++) {
      const device = devices[i];
      try {
        const extractor = await loader({
          modelId,
          device,
          dtype: 'q8',
          progress: (info) =>
            broadcast(entry, {
              ...mapTransformersProgress(info),
              modelId,
              device,
            }),
        });
        return { extractor, device };
      } catch (err) {
        lastError = err;
        const next = devices[i + 1];
        if (next) {
          broadcast(entry, {
            phase: 'device-fallback',
            status: errorText(err, 'device unavailable'),
            modelId,
            device: next,
          });
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(errorText(lastError, 'Failed to load embedding model'));
  }

  async function getExtractor(
    modelId: string,
    preference: EmbeddingDevicePreference,
    onProgress: ProgressListener,
  ): Promise<{ extractor: FeatureExtractor; device: EmbeddingDevice }> {
    const key = `${modelId}\u0000${preference}`;
    let entry = cache.get(key);
    if (!entry) {
      const listeners = new Set<ProgressListener>();
      const created: CacheEntry = {
        // Assigned synchronously below; the loader only broadcasts via
        // `listeners`, which exists before loading starts.
        promise: undefined as unknown as CacheEntry['promise'],
        listeners,
      };
      created.promise = loadWithFallback(modelId, preference, created).catch((err) => {
        if (cache.get(key) === created) cache.delete(key);
        throw err;
      });
      created.promise.catch(() => {});
      entry = created;
      cache.set(key, entry);
    }
    entry.listeners.add(onProgress);
    try {
      return await entry.promise;
    } finally {
      entry.listeners.delete(onProgress);
    }
  }

  function postError(
    id: string | null,
    kind: string | undefined,
    code: string,
    error: string,
  ): void {
    post({
      id,
      type: 'result',
      ok: false,
      ...(kind !== undefined ? { kind } : {}),
      code,
      error,
    });
  }

  function postCancelled(id: string): void {
    post({
      id,
      type: 'result',
      ok: false,
      kind: 'embed',
      code: 'cancelled',
      error: 'Embedding request cancelled',
    });
  }

  function resolveModelId(value: unknown, id: string | null): string | null {
    if (value === undefined) return defaultModelId;
    if (typeof value === 'string' && value !== '') return value;
    postError(id, undefined, 'invalid-request', 'modelId must be a non-empty string');
    return null;
  }

  function resolveDevice(
    value: unknown,
    id: string | null,
  ): EmbeddingDevicePreference | null {
    if (value === undefined) return 'wasm';
    if (value === 'wasm' || value === 'webgpu' || value === 'auto') return value;
    postError(id, undefined, 'invalid-request', 'device must be wasm, webgpu, or auto');
    return null;
  }

  async function handleEmbed(id: string, data: Record<string, unknown>): Promise<void> {
    const texts = data.texts;
    if (!Array.isArray(texts) || texts.length === 0) {
      postError(id, 'embed', 'invalid-request', 'texts must be a non-empty array of strings');
      return;
    }
    if (texts.length > MAX_EMBEDDING_TEXTS) {
      postError(
        id,
        'embed',
        'invalid-request',
        `texts exceeds the maximum batch size of ${MAX_EMBEDDING_TEXTS}`,
      );
      return;
    }
    for (let i = 0; i < texts.length; i++) {
      if (typeof texts[i] !== 'string') {
        postError(id, 'embed', 'invalid-request', `texts[${i}] must be a string`);
        return;
      }
      if ((texts[i] as string).length > MAX_EMBEDDING_TEXT_CHARS) {
        postError(
          id,
          'embed',
          'invalid-request',
          `texts[${i}] exceeds the maximum length of ${MAX_EMBEDDING_TEXT_CHARS} characters`,
        );
        return;
      }
    }
    const modelId = resolveModelId(data.modelId, id);
    if (modelId === null) return;
    const preference = resolveDevice(data.device, id);
    if (preference === null) return;

    const onProgress: ProgressListener = (progress) => {
      if (!cancelled.has(id)) post({ id, type: 'progress', progress });
    };
    try {
      const { extractor, device } = await getExtractor(modelId, preference, onProgress);
      if (cancelled.has(id)) {
        postCancelled(id);
        return;
      }
      post({ id, type: 'progress', progress: { phase: 'embedding', modelId, device } });
      const output = await extractor(texts as string[], {
        pooling: 'mean',
        normalize: true,
      });
      if (cancelled.has(id)) {
        postCancelled(id);
        return;
      }
      const rows = tensorToVectors(output, texts.length);
      // The pipeline is asked to mean-pool + normalize; renormalize here so
      // the guarantee holds even if a backend ignores `normalize`.
      const vectors = rows.map((row) => l2Normalize(row));
      post({
        id,
        type: 'result',
        ok: true,
        kind: 'embed',
        vectors,
        modelId,
        device,
        dimension: vectors[0].length,
      });
    } catch (err) {
      if (cancelled.has(id) || isAbortError(err)) {
        postCancelled(id);
      } else {
        postError(id, 'embed', 'embedding-failed', errorText(err, 'Embedding failed'));
      }
    } finally {
      cancelled.delete(id);
    }
  }

  async function handleInit(id: string, data: Record<string, unknown>): Promise<void> {
    const modelId = resolveModelId(data.modelId, id);
    if (modelId === null) return;
    const preference = resolveDevice(data.device, id);
    if (preference === null) return;
    const onProgress: ProgressListener = (progress) => {
      if (!cancelled.has(id)) post({ id, type: 'progress', progress });
    };
    try {
      const { device } = await getExtractor(modelId, preference, onProgress);
      if (cancelled.has(id)) {
        post({
          id,
          type: 'result',
          ok: false,
          kind: 'init',
          code: 'cancelled',
          error: 'Embedding request cancelled',
        });
        return;
      }
      post({
        id,
        type: 'progress',
        progress: { phase: 'ready', percent: 100, modelId, device },
      });
      post({ id, type: 'result', ok: true, kind: 'init', modelId, device });
    } catch (err) {
      if (cancelled.has(id) || isAbortError(err)) {
        post({
          id,
          type: 'result',
          ok: false,
          kind: 'init',
          code: 'cancelled',
          error: 'Embedding request cancelled',
        });
      } else {
        postError(id, 'init', 'init-failed', errorText(err, 'Failed to load embedding model'));
      }
    } finally {
      cancelled.delete(id);
    }
  }

  async function handleMessage(data: unknown): Promise<void> {
    const id =
      isRecord(data) && typeof data.id === 'string' && data.id !== '' ? data.id : null;
    if (!isRecord(data)) {
      postError(null, undefined, 'unknown-message', 'Malformed embedding worker message');
      return;
    }
    switch (data.type) {
      case 'embed': {
        if (id === null) {
          postError(null, 'embed', 'invalid-request', 'Embedding request is missing an id');
          return;
        }
        await handleEmbed(id, data);
        return;
      }
      case 'init': {
        if (id === null) {
          postError(null, 'init', 'invalid-request', 'Init request is missing an id');
          return;
        }
        await handleInit(id, data);
        return;
      }
      case 'reset': {
        cache.clear();
        post({ id, type: 'result', ok: true, kind: 'reset' });
        return;
      }
      case 'cancel': {
        if (typeof data.targetId === 'string' && data.targetId !== '') {
          cancelled.add(data.targetId);
        }
        post({ id, type: 'result', ok: true, kind: 'cancel' });
        return;
      }
      default: {
        postError(
          id,
          undefined,
          'unknown-message',
          `Unknown message type: ${typeof data.type === 'string' ? data.type : '(missing)'}`,
        );
        return;
      }
    }
  }

  return { handleMessage };
}

// Register only inside a dedicated worker scope (never on a main thread or
// in Node tests, where importing this module must be side-effect free).
const workerScope = globalThis as unknown as Record<string, unknown>;
if (
  typeof workerScope.importScripts === 'function' &&
  typeof workerScope.addEventListener === 'function' &&
  typeof workerScope.postMessage === 'function'
) {
  const handler = createEmbeddingWorkerHandler((message) => {
    (workerScope.postMessage as (value: unknown) => void)(message);
  });
  (workerScope.addEventListener as (
    type: string,
    listener: (event: { data: unknown }) => void,
  ) => void)('message', (event) => {
    void handler.handleMessage(event.data);
  });
}