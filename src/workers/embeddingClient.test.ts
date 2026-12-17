import { describe, expect, it, vi } from 'vitest';
import {
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL_ID,
  EmbeddingClient,
  EmbeddingTimeoutError,
  EmbeddingUnsupportedError,
  createEmbeddingClient,
  embedTexts,
  embeddingClient,
  type EmbeddingWorkerLike,
} from './embeddingClient';
import {
  createEmbeddingWorkerHandler,
  devicesToTry,
  mapTransformersProgress,
  tensorToVectors,
  type EmbeddingPipelineLoader,
  type EmbeddingWorkerResponseMessage,
} from './embedding.worker';

type Listener = (event: { data?: unknown; message?: string }) => void;

interface FakeWorkerOptions {
  autoRespond?: boolean;
}

class FakeWorker implements EmbeddingWorkerLike {
  readonly sent: Record<string, unknown>[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly autoRespond: boolean;
  terminatedCount = 0;
  vectorsFor: (texts: string[]) => number[][] = (texts) =>
    texts.map((text) => [text.length, 1, 2]);

  constructor(options: FakeWorkerOptions = {}) {
    this.autoRespond = options.autoRespond ?? true;
  }

  postMessage(message: unknown, _transfer?: Transferable[]): void {
    void _transfer;
    const record = message as Record<string, unknown>;
    this.sent.push(record);
    if (this.autoRespond) this.respond(record);
  }

  terminate(): void {
    this.terminatedCount += 1;
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(data: unknown): void {
    for (const listener of Array.from(this.listeners.get('message') ?? [])) {
      listener({ data });
    }
  }

  emitError(message: string): void {
    for (const listener of Array.from(this.listeners.get('error') ?? [])) {
      listener({ message });
    }
  }

  lastSent(): Record<string, unknown> {
    return this.sent[this.sent.length - 1];
  }

  sentOfType(type: string): Record<string, unknown>[] {
    return this.sent.filter((message) => message.type === type);
  }

  private respond(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== 'string') return;
    if (message.type === 'embed') {
      this.emit({
        id,
        type: 'progress',
        progress: { phase: 'downloading-model', percent: 10 },
      });
      const texts = message.texts as string[];
      const vectors = this.vectorsFor(texts);
      this.emit({
        id,
        type: 'result',
        ok: true,
        kind: 'embed',
        vectors,
        modelId: typeof message.modelId === 'string' ? message.modelId : EMBEDDING_MODEL_ID,
        device: 'wasm',
        dimension: vectors[0]?.length ?? 0,
      });
      return;
    }
    if (message.type === 'init') {
      this.emit({
        id,
        type: 'result',
        ok: true,
        kind: 'init',
        modelId: typeof message.modelId === 'string' ? message.modelId : EMBEDDING_MODEL_ID,
        device: typeof message.device === 'string' ? message.device : 'wasm',
      });
      return;
    }
    if (message.type === 'reset' || message.type === 'cancel') {
      this.emit({ id, type: 'result', ok: true, kind: message.type });
    }
  }
}

function manualClient(options: Partial<ConstructorParameters<typeof EmbeddingClient>[0]> = {}) {
  const fake = new FakeWorker({ autoRespond: false });
  const client = new EmbeddingClient({ workerFactory: () => fake, ...options });
  return { fake, client };
}

describe('EmbeddingClient', () => {
  it('exports the default model config and a lazy singleton', async () => {
    expect(EMBEDDING_MODEL_ID).toBe('Xenova/all-MiniLM-L6-v2');
    expect(EMBEDDING_DIMENSION).toBe(384);
    expect(embeddingClient).toBeInstanceOf(EmbeddingClient);
    // Empty input through the singleton must not spawn a worker (which
    // would be unavailable in this Node test environment).
    await expect(embedTexts([])).resolves.toEqual([]);
  });

  it('resolves [] for empty input without creating a worker', async () => {
    const factory = vi.fn(() => new FakeWorker());
    const client = new EmbeddingClient({ workerFactory: factory });
    await expect(client.embedTexts([])).resolves.toEqual([]);
    expect(factory).not.toHaveBeenCalled();
    expect(client.started).toBe(false);
  });

  it('rejects non-string texts without creating a worker', async () => {
    const factory = vi.fn(() => new FakeWorker());
    const client = new EmbeddingClient({ workerFactory: factory });
    await expect(
      client.embedTexts(['ok', 7] as unknown as string[]),
    ).rejects.toThrow(TypeError);
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects cleanly in an unsupported environment (no Worker global)', async () => {
    const client = new EmbeddingClient();
    await expect(client.embedTexts(['hello'])).rejects.toBeInstanceOf(
      EmbeddingUnsupportedError,
    );
    expect(client.pendingCount).toBe(0);
    expect(client.started).toBe(false);
  });

  it('matches concurrent requests by id, out of order, and routes progress', async () => {
    const { fake, client } = manualClient();
    const progressB: unknown[] = [];
    const first = client.embedTexts(['a']);
    const second = client.embedTexts(['bb', 'ccc'], {
      onProgress: (progress) => progressB.push(progress),
    });
    expect(fake.sent).toHaveLength(2);
    const [idA, idB] = fake.sent.map((message) => message.id as string);

    fake.emit({
      id: idB,
      type: 'progress',
      progress: { phase: 'downloading-model', percent: 55 },
    });
    fake.emit({ id: idB, type: 'result', ok: true, kind: 'embed', vectors: [[2, 1], [3, 1]] });
    fake.emit({ id: idA, type: 'result', ok: true, kind: 'embed', vectors: [[1, 9]] });

    await expect(second).resolves.toEqual([[2, 1], [3, 1]]);
    await expect(first).resolves.toEqual([[1, 9]]);
    expect(progressB).toEqual([{ phase: 'downloading-model', percent: 55 }]);
    expect(client.pendingCount).toBe(0);
  });

  it('rejects exactly once on a worker error result and cleans up', async () => {
    const { fake, client } = manualClient();
    let settled = 0;
    const promise = client.embedTexts(['x']);
    void promise.then(
      () => {
        settled += 1;
      },
      () => {
        settled += 1;
      },
    );
    const id = fake.sent[0].id as string;
    fake.emit({ id, type: 'result', ok: false, error: 'model exploded', code: 'embedding-failed' });
    await expect(promise).rejects.toThrow('model exploded');
    // Duplicate/late messages for the same id are ignored.
    fake.emit({ id, type: 'result', ok: true, vectors: [[1]] });
    fake.emit({ id, type: 'result', ok: false, error: 'again' });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(1);
    expect(client.pendingCount).toBe(0);
  });

  it('auto-responding fake: embeds, inits, and resets over one worker', async () => {
    const fake = new FakeWorker();
    let created = 0;
    const client = new EmbeddingClient({
      workerFactory: () => {
        created += 1;
        return fake;
      },
    });
    await expect(client.embedTexts(['abcd', 'e'])).resolves.toEqual([
      [4, 1, 2],
      [1, 1, 2],
    ]);
    const init = await client.init({ device: 'webgpu' });
    expect(init).toEqual({ modelId: EMBEDDING_MODEL_ID, device: 'webgpu' });
    await client.reset();
    expect(fake.sentOfType('reset')).toHaveLength(1);
    expect(created).toBe(1);
    expect(client.started).toBe(true);
  });

  it('reset without a worker is a no-op and does not spawn one', async () => {
    const factory = vi.fn(() => new FakeWorker());
    const client = new EmbeddingClient({ workerFactory: factory });
    await expect(client.reset()).resolves.toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
  });

  it('worker crash rejects all pending and the next call recreates the worker', async () => {
    const workers: FakeWorker[] = [];
    const client = new EmbeddingClient({
      workerFactory: () => {
        const worker = new FakeWorker({ autoRespond: workers.length > 0 });
        workers.push(worker);
        return worker;
      },
    });
    const first = client.embedTexts(['stuck']);
    const second = client.embedTexts(['also stuck']);
    expect(workers).toHaveLength(1);
    workers[0].emitError('worker kaboom');
    await expect(first).rejects.toThrow('worker kaboom');
    await expect(second).rejects.toThrow('worker kaboom');
    expect(client.pendingCount).toBe(0);
    expect(client.started).toBe(false);

    await expect(client.embedTexts(['fresh'])).resolves.toEqual([[5, 1, 2]]);
    expect(workers).toHaveLength(2);
  });

  it('a throwing worker factory rejects once and a later call can succeed', async () => {
    let attempts = 0;
    const client = new EmbeddingClient({
      workerFactory: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('spawn failed');
        return new FakeWorker();
      },
    });
    await expect(client.embedTexts(['x'])).rejects.toThrow('spawn failed');
    expect(client.pendingCount).toBe(0);
    await expect(client.embedTexts(['ok'])).resolves.toEqual([[2, 1, 2]]);
    expect(attempts).toBe(2);
  });

  it('terminate rejects pending and the next call recreates the worker', async () => {
    const workers: FakeWorker[] = [];
    const client = new EmbeddingClient({
      workerFactory: () => {
        const worker = new FakeWorker({ autoRespond: workers.length > 0 });
        workers.push(worker);
        return worker;
      },
    });
    const pending = client.embedTexts(['stuck']);
    client.terminate();
    await expect(pending).rejects.toThrow(/terminated/);
    expect(workers[0].terminatedCount).toBe(1);
    await expect(client.embedTexts(['again'])).resolves.toEqual([[5, 1, 2]]);
    expect(workers).toHaveLength(2);
  });

  it('cancel(id) rejects that request and notifies the worker', async () => {
    const { fake, client } = manualClient();
    const promise = client.embedTexts(['slow']);
    const id = fake.sent[0].id as string;
    client.cancel(id);
    await expect(promise).rejects.toThrow(/cancelled/);
    const cancels = fake.sentOfType('cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0].targetId).toBe(id);
    // A late result is ignored.
    fake.emit({ id, type: 'result', ok: true, vectors: [[1]] });
    expect(client.pendingCount).toBe(0);
  });

  it('AbortSignal cancels the request; a pre-aborted signal never spawns', async () => {
    const { fake, client } = manualClient();
    const controller = new AbortController();
    const promise = client.embedTexts(['slow'], { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toThrow(/cancelled/);
    expect(fake.sentOfType('cancel')).toHaveLength(1);

    const factory = vi.fn(() => new FakeWorker());
    const client2 = new EmbeddingClient({ workerFactory: factory });
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client2.embedTexts(['x'], { signal: preAborted.signal }),
    ).rejects.toThrow(/cancelled/);
    expect(factory).not.toHaveBeenCalled();
  });

  it('times out a silent worker, rejects with EmbeddingTimeoutError, and cancels', async () => {
    const { fake, client } = manualClient({ timeoutMs: 15 });
    const promise = client.embedTexts(['nobody answers']);
    await expect(promise).rejects.toBeInstanceOf(EmbeddingTimeoutError);
    expect(fake.sentOfType('cancel')).toHaveLength(1);
    expect(client.pendingCount).toBe(0);
  });

  it('rejects malformed vectors from the worker instead of resolving them', async () => {
    const fake = new FakeWorker();
    fake.vectorsFor = () => [[1, 2]]; // one vector for two texts
    const client = new EmbeddingClient({ workerFactory: () => fake });
    await expect(client.embedTexts(['one', 'two'])).rejects.toThrow(/invalid/);
    expect(client.pendingCount).toBe(0);
  });

  it('dispose rejects pending requests and permanently disables the client', async () => {
    const { fake, client } = manualClient();
    const promise = client.embedTexts(['pending']);
    client.dispose();
    await expect(promise).rejects.toThrow(/disposed/);
    expect(fake.terminatedCount).toBe(1);
    await expect(client.embedTexts(['later'])).rejects.toThrow(/disposed/);
    expect(client.pendingCount).toBe(0);
  });

  it('createEmbeddingClient builds independent clients with injected factories', async () => {
    const client = createEmbeddingClient({ workerFactory: () => new FakeWorker() });
    await expect(client.embedTexts(['abc'])).resolves.toEqual([[3, 1, 2]]);
    client.dispose();
  });
});

describe('embedding.worker handler (injected pipeline loader)', () => {
  function makeHandler(loader: EmbeddingPipelineLoader) {
    const posts: EmbeddingWorkerResponseMessage[] = [];
    const handler = createEmbeddingWorkerHandler((message) => posts.push(message), {
      loadPipeline: loader,
      hasWebGpu: false,
    });
    return { posts, handler };
  }

  it('falls back from WebGPU to wasm when pipeline creation fails', async () => {
    const devices: string[] = [];
    const loader: EmbeddingPipelineLoader = async (options) => {
      devices.push(options.device);
      if (options.device === 'webgpu') throw new Error('webgpu unavailable');
      options.progress({ status: 'downloading', progress: 42, file: 'model_quantized.onnx' });
      return async (texts) => ({
        dims: [texts.length, 2],
        data: new Float32Array([3, 4, 4, 4]),
      });
    };
    const { posts, handler } = makeHandler(loader);
    await handler.handleMessage({
      id: 'r1',
      type: 'embed',
      texts: ['alpha', 'beta'],
      device: 'webgpu',
    });
    expect(devices).toEqual(['webgpu', 'wasm']);
    expect(
      posts.some(
        (message) =>
          message.type === 'progress' &&
          message.progress.phase === 'device-fallback',
      ),
    ).toBe(true);
    expect(
      posts.some(
        (message) =>
          message.type === 'progress' &&
          message.progress.phase === 'downloading-model' &&
          message.progress.percent === 42,
      ),
    ).toBe(true);
    const result = posts.find((message) => message.type === 'result');
    expect(result).toBeDefined();
    if (!result || result.type !== 'result') throw new Error('expected a result');
    expect(result.ok).toBe(true);
    expect(result.device).toBe('wasm');
    expect(result.dimension).toBe(2);
    // [3,4] and [4,4] L2-normalized.
    expect(result.vectors?.[0][0]).toBeCloseTo(0.6, 12);
    expect(result.vectors?.[0][1]).toBeCloseTo(0.8, 12);
    expect(result.vectors?.[1][0]).toBeCloseTo(Math.SQRT1_2, 12);
  });

  it('caches the pipeline per model/device until reset', async () => {
    let loads = 0;
    const loader: EmbeddingPipelineLoader = async () => {
      loads += 1;
      return async (texts) => ({
        dims: [texts.length, 1],
        data: new Float32Array(texts.map(() => 2)),
      });
    };
    const { posts, handler } = makeHandler(loader);
    await handler.handleMessage({ id: '1', type: 'embed', texts: ['a'] });
    await handler.handleMessage({ id: '2', type: 'embed', texts: ['b'] });
    expect(loads).toBe(1);
    await handler.handleMessage({ id: '3', type: 'reset' });
    await handler.handleMessage({ id: '4', type: 'embed', texts: ['c'] });
    expect(loads).toBe(2);
    const results = posts.filter((message) => message.type === 'result' && message.ok);
    expect(results).toHaveLength(4);
  });

  it('cooperatively cancels an in-flight embed and still answers', async () => {
    let resolveOutput!: (value: unknown) => void;
    const outputPromise = new Promise<unknown>((resolve) => {
      resolveOutput = resolve;
    });
    const loader: EmbeddingPipelineLoader = async () => async () => outputPromise;
    const { posts, handler } = makeHandler(loader);
    const pending = handler.handleMessage({ id: 'r1', type: 'embed', texts: ['hello'] });
    await handler.handleMessage({ id: 'c1', type: 'cancel', targetId: 'r1' });
    resolveOutput({ dims: [1, 2], data: new Float32Array([1, 0]) });
    await pending;
    const result = posts.find(
      (message) => message.type === 'result' && message.id === 'r1',
    );
    expect(result).toBeDefined();
    if (!result || result.type !== 'result') throw new Error('expected a result');
    expect(result.ok).toBe(false);
    expect(result.code).toBe('cancelled');
    expect(result.vectors).toBeUndefined();
  });

  it('answers unknown and malformed messages with errors instead of silence', async () => {
    const loader: EmbeddingPipelineLoader = async () => {
      throw new Error('loader must not be called for unknown messages');
    };
    const { posts, handler } = makeHandler(loader);
    await handler.handleMessage({ id: 'u1', type: 'bogus' });
    await handler.handleMessage(null);
    await handler.handleMessage({ type: 'embed', texts: ['no id'] });
    const errors = posts.filter((message) => message.type === 'result' && !message.ok);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatchObject({ id: 'u1', code: 'unknown-message' });
    expect(errors[1]).toMatchObject({ id: null });
  });

  it('validates embed requests (empty batch, non-strings, bad device)', async () => {
    let loads = 0;
    const loader: EmbeddingPipelineLoader = async () => {
      loads += 1;
      return async () => ({ dims: [1, 1], data: new Float32Array([1]) });
    };
    const { posts, handler } = makeHandler(loader);
    await handler.handleMessage({ id: 'a', type: 'embed', texts: [] });
    await handler.handleMessage({ id: 'b', type: 'embed', texts: [42] });
    await handler.handleMessage({ id: 'c', type: 'embed', texts: ['x'], device: 'tpu' });
    await handler.handleMessage({ id: 'd', type: 'embed', texts: 'not-an-array' });
    expect(loads).toBe(0);
    const errors = posts.filter((message) => message.type === 'result' && !message.ok);
    expect(errors).toHaveLength(4);
    for (const error of errors) {
      if (error.type === 'result') expect(error.code).toBe('invalid-request');
    }
  });

  it('reports pipeline load failure as an error result for the waiting request', async () => {
    const loader: EmbeddingPipelineLoader = async () => {
      throw new Error('network down');
    };
    const { posts, handler } = makeHandler(loader);
    await handler.handleMessage({ id: 'r1', type: 'embed', texts: ['hello'] });
    const result = posts.find((message) => message.type === 'result');
    expect(result).toBeDefined();
    if (!result || result.type !== 'result') throw new Error('expected a result');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('network down');
  });
});

describe('embedding.worker pure helpers', () => {
  it('devicesToTry encodes the webgpu->wasm fallback', () => {
    expect(devicesToTry('webgpu', true)).toEqual(['webgpu', 'wasm']);
    expect(devicesToTry('webgpu', false)).toEqual(['webgpu', 'wasm']);
    expect(devicesToTry('auto', true)).toEqual(['webgpu', 'wasm']);
    expect(devicesToTry('auto', false)).toEqual(['wasm']);
    expect(devicesToTry('wasm', true)).toEqual(['wasm']);
  });

  it('mapTransformersProgress is defensive and clamps percent', () => {
    expect(mapTransformersProgress(null)).toEqual({ phase: 'loading-model' });
    expect(mapTransformersProgress('downloading')).toEqual({ phase: 'loading-model' });
    expect(
      mapTransformersProgress({ status: 'downloading', progress: 140, file: 'm.onnx' }),
    ).toEqual({ phase: 'downloading-model', percent: 100, status: 'downloading', file: 'm.onnx' });
    expect(mapTransformersProgress({ status: 'ready' })).toEqual({
      phase: 'ready',
      percent: 100,
      status: 'ready',
    });
    expect(mapTransformersProgress({ status: 'progress', loaded: 50, total: 200 })).toEqual({
      phase: 'downloading-model',
      percent: 25,
      status: 'progress',
      loaded: 50,
      total: 200,
    });
  });

  it('tensorToVectors converts dims/data, 1-D singles, and tolist output', () => {
    expect(
      tensorToVectors({ dims: [2, 3], data: new Float32Array([1, 2, 3, 4, 5, 6]) }, 2),
    ).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(tensorToVectors({ dims: [3], data: new Float32Array([7, 8, 9]) }, 1)).toEqual([
      [7, 8, 9],
    ]);
    expect(tensorToVectors({ tolist: () => [[1, 2]] }, 1)).toEqual([[1, 2]]);
    expect(tensorToVectors([[1, 2], [3, 4]], 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('tensorToVectors throws on shape, count, and finiteness mismatches', () => {
    expect(() => tensorToVectors({ dims: [3, 2], data: new Float32Array(6) }, 2)).toThrow();
    expect(() => tensorToVectors({ dims: [2, 2], data: new Float32Array(3) }, 2)).toThrow();
    expect(() =>
      tensorToVectors({ dims: [1, 2], data: new Float32Array([1, Number.NaN]) }, 1),
    ).toThrow();
    expect(() => tensorToVectors({ dims: [2, 2, 1], data: new Float32Array(4) }, 2)).toThrow();
    expect(() => tensorToVectors(null, 1)).toThrow();
    expect(() => tensorToVectors([[1], [1, 2]], 2)).toThrow();
  });
});