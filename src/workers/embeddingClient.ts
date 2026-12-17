/**
 * Main-thread client for `embedding.worker.ts`.
 *
 * Lazily creates a single module Worker on first use, correlates requests
 * by id (concurrent requests may complete out of order), routes progress to
 * the owning request, and guarantees every pending promise settles exactly
 * once — on success, worker error result, worker crash (`error` event),
 * timeout, cancellation, or termination. After a crash/termination the
 * next call transparently creates a fresh worker.
 *
 * In environments without `Worker` (SSR, Node tests) the default factory
 * rejects with {@link EmbeddingUnsupportedError}; tests inject a fake via
 * `workerFactory`. First embedding use downloads the model in the worker
 * (network + user consent handled by the UI layer), which is why the
 * default timeout is generous and progress reporting exists.
 */

export const EMBEDDING_MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
/** Output dimension of {@link EMBEDDING_MODEL_ID}; other models differ. */
export const EMBEDDING_DIMENSION = 384;
/** Default client configuration. `timeoutMs: 0` in call options disables a timeout. */
export const EMBEDDING_CONFIG = Object.freeze({
  modelId: EMBEDDING_MODEL_ID,
  dimension: EMBEDDING_DIMENSION,
  defaultTimeoutMs: 120_000,
});

export type EmbeddingDevicePreference = 'wasm' | 'webgpu' | 'auto';
export type EmbeddingDevice = 'wasm' | 'webgpu';

export interface EmbeddingProgress {
  /** e.g. `loading-model`, `downloading-model`, `device-fallback`, `embedding`, `ready`. */
  phase: string;
  percent?: number;
  status?: string;
  file?: string;
  loaded?: number;
  total?: number;
  modelId?: string;
  device?: string;
}

export interface EmbedTextsOptions {
  modelId?: string;
  device?: EmbeddingDevicePreference;
  /** Per-request timeout. `0` (or `Infinity`) disables it; default from client config. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: EmbeddingProgress) => void;
}

export interface EmbeddingInitResult {
  modelId: string;
  device?: string;
  dimension?: number;
}

/** Structural subset of the Worker interface the client needs (fakes included). */
export interface EmbeddingWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate?: () => void;
  addEventListener(
    type: string,
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void;
  removeEventListener?: (
    type: string,
    listener: (event: { data?: unknown; message?: string }) => void,
  ) => void;
  onmessage?: ((event: { data?: unknown }) => void) | null;
  onerror?: ((event: { message?: string }) => void) | null;
}

export type EmbeddingWorkerFactory = () => EmbeddingWorkerLike;

export interface EmbeddingClientOptions {
  workerFactory?: EmbeddingWorkerFactory;
  modelId?: string;
  device?: EmbeddingDevicePreference;
  /** Default per-request timeout in ms; `0` disables. Default 120s (first use downloads the model). */
  timeoutMs?: number;
  createRequestId?: () => string;
}

export class EmbeddingUnsupportedError extends Error {
  readonly code = 'unsupported-environment' as const;
  constructor(
    message = 'Embedding Worker is not available in this environment',
  ) {
    super(message);
    this.name = 'EmbeddingUnsupportedError';
  }
}

export class EmbeddingTimeoutError extends Error {
  readonly code = 'timeout' as const;
  constructor(message = 'Embedding request timed out') {
    super(message);
    this.name = 'EmbeddingTimeoutError';
  }
}

export class EmbeddingWorkerError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'EmbeddingWorkerError';
    if (code !== undefined) this.code = code;
  }
}

type WorkerEventListener = (event: { data?: unknown; message?: string }) => void;

interface PendingRequest {
  kind: 'embed' | 'init' | 'reset';
  expectedCount: number;
  resolve: (value: WorkerResultPayload) => void;
  reject: (reason: Error) => void;
  onProgress?: (progress: EmbeddingProgress) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  abortHandler: (() => void) | null;
}

interface WorkerResultPayload {
  vectors?: number[][];
  modelId?: string;
  device?: string;
  dimension?: number;
}

interface AttachedHandlers {
  message: WorkerEventListener;
  error: WorkerEventListener;
  style: 'events' | 'props';
}

function defaultWorkerFactory(): EmbeddingWorkerLike {
  if (typeof Worker === 'undefined') {
    throw new EmbeddingUnsupportedError();
  }
  return new Worker(new URL('./embedding.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as EmbeddingWorkerLike;
}

function abortError(_signal?: AbortSignal): Error {
  void _signal;
  return cancelledError();
}

function cancelledError(): Error {
  const err = new Error('Embedding request cancelled');
  err.name = 'AbortError';
  return err;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function coerceProgress(value: unknown): EmbeddingProgress {
  if (!isRecord(value)) return { phase: 'loading-model' };
  const progress: EmbeddingProgress = {
    phase: typeof value.phase === 'string' ? value.phase : 'loading-model',
  };
  if (typeof value.percent === 'number' && Number.isFinite(value.percent)) {
    progress.percent = value.percent;
  }
  if (typeof value.status === 'string') progress.status = value.status;
  if (typeof value.file === 'string') progress.file = value.file;
  if (typeof value.loaded === 'number' && Number.isFinite(value.loaded)) {
    progress.loaded = value.loaded;
  }
  if (typeof value.total === 'number' && Number.isFinite(value.total)) {
    progress.total = value.total;
  }
  if (typeof value.modelId === 'string') progress.modelId = value.modelId;
  if (typeof value.device === 'string') progress.device = value.device;
  return progress;
}

/** Validate worker vectors for an embed result; throws {@link EmbeddingWorkerError}. */
function validateVectors(value: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(value) || value.length !== expectedCount) {
    throw new EmbeddingWorkerError(
      'Embedding worker returned an invalid number of vectors',
    );
  }
  let dimension = -1;
  return value.map((row, index) => {
    if (!Array.isArray(row) && !(row instanceof Float32Array)) {
      throw new EmbeddingWorkerError(
        `Embedding worker returned an invalid vector at index ${index}`,
      );
    }
    const values = Array.from(row as ArrayLike<number>);
    if (values.length === 0) {
      throw new EmbeddingWorkerError(
        `Embedding worker returned an empty vector at index ${index}`,
      );
    }
    if (dimension === -1) dimension = values.length;
    if (values.length !== dimension) {
      throw new EmbeddingWorkerError(
        'Embedding worker returned vectors with inconsistent dimensions',
      );
    }
    for (const component of values) {
      if (typeof component !== 'number' || !Number.isFinite(component)) {
        throw new EmbeddingWorkerError(
          'Embedding worker returned a non-finite vector component',
        );
      }
    }
    return values;
  });
}

export class EmbeddingClient {
  private worker: EmbeddingWorkerLike | null = null;
  private handlers: AttachedHandlers | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private disposed = false;
  private counter = 0;

  private readonly workerFactory: EmbeddingWorkerFactory;
  private readonly defaultModelId: string;
  private readonly defaultDevice: EmbeddingDevicePreference;
  private readonly defaultTimeoutMs: number;
  private readonly createRequestIdFn?: () => string;

  constructor(options: EmbeddingClientOptions = {}) {
    this.workerFactory = options.workerFactory ?? defaultWorkerFactory;
    this.defaultModelId = options.modelId ?? EMBEDDING_MODEL_ID;
    this.defaultDevice = options.device ?? 'wasm';
    this.defaultTimeoutMs = options.timeoutMs ?? EMBEDDING_CONFIG.defaultTimeoutMs;
    this.createRequestIdFn = options.createRequestId;
  }

  /** Whether a worker is currently alive. */
  get started(): boolean {
    return this.worker !== null;
  }

  /** Number of in-flight requests. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Embed texts on-device. Returns one vector per input text, in order.
   * Empty input resolves `[]` without creating a worker.
   */
  async embedTexts(
    texts: readonly string[],
    options: EmbedTextsOptions = {},
  ): Promise<number[][]> {
    if (!Array.isArray(texts)) {
      throw new TypeError('texts must be an array of strings');
    }
    for (let i = 0; i < texts.length; i++) {
      if (typeof texts[i] !== 'string') {
        throw new TypeError(`texts[${i}] must be a string`);
      }
    }
    if (options.signal?.aborted) throw abortError(options.signal);
    if (texts.length === 0) return [];
    const modelId = this.resolveModelId(options.modelId);
    const device = this.resolveDevice(options.device);
    const payload = await this.sendRequest(
      'embed',
      { texts: [...texts], modelId, device },
      options,
    );
    return payload.vectors ?? [];
  }

  /** Alias for {@link embedTexts}. */
  embed(texts: readonly string[], options: EmbedTextsOptions = {}): Promise<number[][]> {
    return this.embedTexts(texts, options);
  }

  /** Load (or confirm) the embedding pipeline without embedding anything. */
  async init(options: EmbedTextsOptions = {}): Promise<EmbeddingInitResult> {
    if (options.signal?.aborted) throw abortError(options.signal);
    const modelId = this.resolveModelId(options.modelId);
    const device = this.resolveDevice(options.device);
    const payload = await this.sendRequest('init', { modelId, device }, options);
    return {
      modelId: payload.modelId ?? modelId,
      ...(payload.device !== undefined ? { device: payload.device } : {}),
      ...(payload.dimension !== undefined ? { dimension: payload.dimension } : {}),
    };
  }

  /**
   * Ask the worker to drop its cached pipelines. No worker yet means
   * nothing to reset (and none is created). In-flight requests are not
   * cancelled by a reset.
   */
  async reset(options: EmbedTextsOptions = {}): Promise<void> {
    if (this.disposed) throw new Error('Embedding client was disposed');
    if (!this.worker) return;
    await this.sendRequest('reset', {}, options);
  }

  /**
   * Cancel one pending request (by id) or, with no id, every pending
   * request. The worker is sent a cooperative `cancel` message; the
   * cancelled promise rejects immediately.
   */
  cancel(requestId?: string): void {
    if (requestId !== undefined) {
      this.cancelOne(requestId);
      return;
    }
    for (const id of Array.from(this.pending.keys())) this.cancelOne(id);
  }

  /**
   * Terminate the worker and reject all pending requests. The client stays
   * usable: the next call creates a fresh worker.
   */
  terminate(): void {
    this.teardownWorker(new Error('Embedding worker was terminated'));
  }

  /** Terminate the worker and permanently disable this client. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardownWorker(new Error('Embedding client was disposed'));
  }

  private resolveModelId(value: string | undefined): string {
    const modelId = value ?? this.defaultModelId;
    if (typeof modelId !== 'string' || modelId === '') {
      throw new TypeError('modelId must be a non-empty string');
    }
    return modelId;
  }

  private resolveDevice(value: EmbeddingDevicePreference | undefined): EmbeddingDevicePreference {
    const device = value ?? this.defaultDevice;
    if (device !== 'wasm' && device !== 'webgpu' && device !== 'auto') {
      throw new TypeError('device must be wasm, webgpu, or auto');
    }
    return device;
  }

  private nextId(): string {
    if (this.createRequestIdFn) return this.createRequestIdFn();
    const cryptoObj = globalThis.crypto as Crypto | undefined;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
    this.counter += 1;
    return `embed-${Date.now().toString(36)}-${this.counter.toString(36)}-${Math.floor(
      Math.random() * 0xffffffff,
    ).toString(36)}`;
  }

  private resolveTimeout(value: number | undefined): number | null {
    const timeoutMs = value ?? this.defaultTimeoutMs;
    if (timeoutMs === 0 || timeoutMs === Infinity) return null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
    return null;
  }

  private sendRequest(
    kind: PendingRequest['kind'],
    fields: Record<string, unknown>,
    options: EmbedTextsOptions,
  ): Promise<WorkerResultPayload> {
    return new Promise<WorkerResultPayload>((resolve, reject) => {
      if (this.disposed) {
        reject(new Error('Embedding client was disposed'));
        return;
      }
      if (options.signal?.aborted) {
        reject(abortError(options.signal));
        return;
      }
      const id = this.nextId();
      const entry: PendingRequest = {
        kind,
        expectedCount:
          kind === 'embed' && Array.isArray(fields.texts) ? fields.texts.length : 0,
        resolve,
        reject,
        onProgress: options.onProgress,
        timer: null,
        signal: options.signal,
        abortHandler: null,
      };
      const timeoutMs = this.resolveTimeout(options.timeoutMs);
      if (timeoutMs !== null) {
        entry.timer = setTimeout(() => {
          this.settleReject(
            id,
            new EmbeddingTimeoutError(
              `Embedding request timed out after ${timeoutMs}ms`,
            ),
          );
          this.sendCancel(id);
        }, timeoutMs);
      }
      if (options.signal) {
        const handler = () => {
          this.settleReject(id, abortError(options.signal));
          this.sendCancel(id);
        };
        entry.abortHandler = handler;
        options.signal.addEventListener('abort', handler, { once: true });
      }
      this.pending.set(id, entry);
      try {
        const worker = this.getOrCreateWorker();
        worker.postMessage({ id, type: kind, ...fields });
      } catch (err) {
        this.settleReject(
          id,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    });
  }

  private cleanup(entry: PendingRequest): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.abortHandler) {
      entry.signal.removeEventListener('abort', entry.abortHandler);
      entry.abortHandler = null;
    }
  }

  private settleResolve(id: string, value: WorkerResultPayload): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    this.cleanup(entry);
    entry.resolve(value);
    return true;
  }

  private settleReject(id: string, reason: Error): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    this.cleanup(entry);
    entry.reject(reason);
    return true;
  }

  private cancelOne(id: string): void {
    if (this.settleReject(id, cancelledError())) this.sendCancel(id);
  }

  private sendCancel(targetId: string): void {
    try {
      this.worker?.postMessage({ id: this.nextId(), type: 'cancel', targetId });
    } catch {
      // Best effort: the local promise has already settled.
    }
  }

  private handleMessage = (event: { data?: unknown }): void => {
    const data = event.data;
    if (!isRecord(data) || typeof data.id !== 'string') return;
    const entry = this.pending.get(data.id);
    if (!entry) return;
    if (data.type === 'progress') {
      try {
        entry.onProgress?.(coerceProgress(data.progress));
      } catch {
        // A throwing progress listener must not wedge the request.
      }
      return;
    }
    if (data.type !== 'result') return;
    if (data.ok === true) {
      let vectors: number[][] | undefined;
      if (entry.kind === 'embed') {
        try {
          vectors = validateVectors(data.vectors, entry.expectedCount);
        } catch (err) {
          this.settleReject(
            data.id,
            err instanceof Error ? err : new EmbeddingWorkerError(String(err)),
          );
          return;
        }
      }
      this.settleResolve(data.id, {
        ...(vectors !== undefined ? { vectors } : {}),
        ...(typeof data.modelId === 'string' ? { modelId: data.modelId } : {}),
        ...(typeof data.device === 'string' ? { device: data.device } : {}),
        ...(typeof data.dimension === 'number' && Number.isFinite(data.dimension)
          ? { dimension: data.dimension }
          : {}),
      });
      return;
    }
    const message =
      typeof data.error === 'string' && data.error !== ''
        ? data.error
        : 'Embedding worker request failed';
    const code = typeof data.code === 'string' ? data.code : undefined;
    this.settleReject(data.id, new EmbeddingWorkerError(message, code));
  };

  private handleWorkerError = (event: { message?: string }): void => {
    const message =
      typeof event.message === 'string' && event.message !== ''
        ? event.message
        : 'Embedding worker crashed';
    this.teardownWorker(new Error(message));
  };

  private getOrCreateWorker(): EmbeddingWorkerLike {
    if (this.worker) return this.worker;
    if (this.disposed) throw new Error('Embedding client was disposed');
    const worker = this.workerFactory();
    const message: WorkerEventListener = (event) => this.handleMessage(event);
    const error: WorkerEventListener = (event) => this.handleWorkerError(event);
    let style: AttachedHandlers['style'] = 'events';
    if (typeof worker.addEventListener === 'function') {
      worker.addEventListener('message', message);
      worker.addEventListener('error', error);
      worker.addEventListener('messageerror', error);
    } else {
      style = 'props';
      worker.onmessage = (event) => this.handleMessage(event);
      worker.onerror = (event) => this.handleWorkerError(event);
    }
    this.handlers = { message, error, style };
    this.worker = worker;
    return worker;
  }

  private detachHandlers(worker: EmbeddingWorkerLike): void {
    const handlers = this.handlers;
    this.handlers = null;
    if (!handlers) return;
    try {
      if (handlers.style === 'events') {
        worker.removeEventListener?.('message', handlers.message);
        worker.removeEventListener?.('error', handlers.error);
        worker.removeEventListener?.('messageerror', handlers.error);
      } else {
        if (worker.onmessage) worker.onmessage = null;
        if (worker.onerror) worker.onerror = null;
      }
    } catch {
      // Detaching from a dead worker is best effort.
    }
  }

  /** Reject every pending request, then drop (and terminate) the worker. */
  private teardownWorker(reason: Error): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) this.detachHandlers(worker);
    for (const [id, entry] of Array.from(this.pending.entries())) {
      this.pending.delete(id);
      this.cleanup(entry);
      entry.reject(reason);
    }
    try {
      worker?.terminate?.();
    } catch {
      // Already dead; nothing to do.
    }
  }
}

/** Create an embedding client (lazily spawns its worker on first use). */
export function createEmbeddingClient(options: EmbeddingClientOptions = {}): EmbeddingClient {
  return new EmbeddingClient(options);
}

/** Default singleton client; its worker is created lazily on first use. */
export const embeddingClient = new EmbeddingClient();

/** Convenience wrapper over the default singleton. */
export function embedTexts(
  texts: readonly string[],
  options: EmbedTextsOptions = {},
): Promise<number[][]> {
  return embeddingClient.embedTexts(texts, options);
}