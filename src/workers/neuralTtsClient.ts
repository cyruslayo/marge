import type { KokoroVoiceId } from './neuralTtsVoices';

export type KokoroQuality = 'natural' | 'fast';

export interface KokoroAudioClip {
  pcm: Float32Array;
  sampleRate: number;
}

export interface KokoroProgressEvent {
  progress: number;
  phase: 'downloading' | 'initializing';
  loadedBytes?: number;
  totalBytes?: number;
  device?: 'webgpu' | 'wasm';
}

export interface KokoroSynthesizeOptions {
  signal?: AbortSignal;
  onProgress?: (event: KokoroProgressEvent) => void;
}

interface WorkerMessage {
  id?: string;
  type?: 'progress' | 'result';
  progress?: number;
  phase?: 'downloading' | 'initializing';
  loadedBytes?: number;
  totalBytes?: number;
  device?: 'webgpu' | 'wasm';
  ok?: boolean;
  pcm?: Float32Array;
  sampleRate?: number;
  error?: string;
}

interface JobWaiter {
  aborted: boolean;
  signal?: AbortSignal;
  onProgress?: (event: KokoroProgressEvent) => void;
  resolve: (clip: KokoroAudioClip) => void;
  reject: (err: unknown) => void;
  cleanupAbort: () => void;
}

interface PendingJob {
  id: string;
  cacheKey: string;
  text: string;
  voice: KokoroVoiceId;
  speed: number;
  quality: KokoroQuality;
  priority: 'foreground' | 'prefetch';
  waiters: JobWaiter[];
}

const MAX_CACHE_ENTRIES = 16;
const DEFAULT_SAMPLE_RATE = 44100;
const MODEL_CACHE_NAME = 'transformers-cache';
const VOICE_CACHE_NAME = 'marge-supertonic-voices-v1';

let kokoroWorker: Worker | null = null;
let modelReady = false;
let qualityMode: KokoroQuality = 'natural';
let activeJob: PendingJob | null = null;
const queue: PendingJob[] = [];
const clipCache = new Map<string, KokoroAudioClip>();

function createAbortError(): Error {
  const err = new Error('Synthesis aborted');
  err.name = 'AbortError';
  return err;
}

export function isKokoroSupported(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof Worker !== 'function') return false;
  return (
    typeof window.AudioContext === 'function' ||
    typeof (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext === 'function'
  );
}

function getCacheKey(text: string, voice: KokoroVoiceId, speed: number): string {
  return `${qualityMode}|${voice}|${speed}|${text}`;
}

/** Switch between natural (more denoising steps) and fast synthesis; cached clips are mode-scoped. */
export function setKokoroQuality(quality: KokoroQuality): void {
  if (quality === qualityMode) return;
  qualityMode = quality;
  clipCache.clear();
  dropQueuedPrefetches();
}

function getCached(key: string): KokoroAudioClip | null {
  const hit = clipCache.get(key);
  if (!hit) return null;
  // Refresh LRU order.
  clipCache.delete(key);
  clipCache.set(key, hit);
  return hit;
}

function setCached(key: string, clip: KokoroAudioClip): void {
  if (clipCache.has(key)) clipCache.delete(key);
  clipCache.set(key, clip);
  while (clipCache.size > MAX_CACHE_ENTRIES) {
    const oldest = clipCache.keys().next().value;
    if (oldest === undefined) break;
    clipCache.delete(oldest);
  }
}

function rejectJobWaiters(job: PendingJob, err: unknown): void {
  for (const waiter of job.waiters) {
    if (waiter.aborted) continue;
    waiter.aborted = true;
    waiter.cleanupAbort();
    waiter.reject(err);
  }
}

function resolveJobWaiters(job: PendingJob, clip: KokoroAudioClip): void {
  for (const waiter of job.waiters) {
    if (waiter.aborted) continue;
    waiter.aborted = true;
    waiter.cleanupAbort();
    waiter.resolve(clip);
  }
}

function getKokoroWorker(): Worker {
  if (!kokoroWorker) {
    kokoroWorker = new Worker(new URL('./neuralTts.worker.ts', import.meta.url), {
      type: 'module',
    });
    kokoroWorker.addEventListener('message', handleWorkerMessage);
    kokoroWorker.addEventListener('error', (event) => {
      const err = new Error(event.message || 'Kokoro worker crashed');
      const current = activeJob;
      activeJob = null;
      if (current) rejectJobWaiters(current, err);
      while (queue.length > 0) {
        rejectJobWaiters(queue.shift()!, err);
      }
    });
  }
  return kokoroWorker;
}

function handleWorkerMessage(event: MessageEvent<WorkerMessage>): void {
  const msg = event.data;
  if (!msg || !activeJob || msg.id !== activeJob.id) return;

  if (msg.type === 'progress' && typeof msg.progress === 'number') {
    const payload: KokoroProgressEvent = {
      progress: msg.progress,
      phase: msg.phase === 'initializing' ? 'initializing' : 'downloading',
      loadedBytes: typeof msg.loadedBytes === 'number' ? msg.loadedBytes : undefined,
      totalBytes: typeof msg.totalBytes === 'number' ? msg.totalBytes : undefined,
      device: msg.device === 'webgpu' || msg.device === 'wasm' ? msg.device : undefined,
    };
    for (const waiter of activeJob.waiters) {
      if (!waiter.aborted) waiter.onProgress?.(payload);
    }
    return;
  }

  if (msg.type === 'result') {
    const finished = activeJob;
    activeJob = null;

    if (msg.ok && msg.pcm instanceof Float32Array) {
      modelReady = true;
      const clip: KokoroAudioClip = {
        pcm: msg.pcm,
        sampleRate: typeof msg.sampleRate === 'number' ? msg.sampleRate : DEFAULT_SAMPLE_RATE,
      };
      setCached(finished.cacheKey, clip);
      resolveJobWaiters(finished, clip);
    } else {
      rejectJobWaiters(finished, new Error(msg.error || 'Kokoro speech synthesis failed'));
    }

    pumpQueue();
  }
}

function pumpQueue(): void {
  if (activeJob) return;
  while (queue.length > 0) {
    const next = queue.shift()!;
    const hasLiveWaiter = next.waiters.some((waiter) => !waiter.aborted);
    if (!hasLiveWaiter) continue;

    const cached = getCached(next.cacheKey);
    if (cached) {
      resolveJobWaiters(next, cached);
      continue;
    }

    activeJob = next;
    try {
      const worker = getKokoroWorker();
      worker.postMessage({
        id: next.id,
        type: 'synthesize',
        text: next.text,
        voice: next.voice,
        speed: next.speed,
        quality: next.quality,
      });
    } catch (err) {
      activeJob = null;
      rejectJobWaiters(next, err);
      continue;
    }
    return;
  }
}

function dropQueuedPrefetches(): void {
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (queue[i].priority === 'prefetch') {
      const [dropped] = queue.splice(i, 1);
      rejectJobWaiters(dropped, createAbortError());
    }
  }
}

function attachWaiter(
  job: PendingJob,
  priority: 'foreground' | 'prefetch',
  options?: KokoroSynthesizeOptions
): Promise<KokoroAudioClip> {
  if (priority === 'foreground') {
    job.priority = 'foreground';
  }
  return new Promise<KokoroAudioClip>((resolve, reject) => {
    const signal = options?.signal;
    const waiter: JobWaiter = {
      aborted: false,
      signal,
      onProgress: options?.onProgress,
      resolve,
      reject,
      cleanupAbort: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      },
    };
    const onAbort = () => {
      if (waiter.aborted) return;
      waiter.aborted = true;
      waiter.onProgress = undefined;
      waiter.cleanupAbort();
      waiter.reject(createAbortError());

      if (activeJob !== job && job.waiters.every((w) => w.aborted)) {
        const idx = queue.indexOf(job);
        if (idx >= 0) queue.splice(idx, 1);
      }
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    job.waiters.push(waiter);
  });
}

function enqueueSynthesis(
  text: string,
  voice: KokoroVoiceId,
  speed: number,
  priority: 'foreground' | 'prefetch',
  options?: KokoroSynthesizeOptions
): Promise<KokoroAudioClip> {
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return Promise.resolve({ pcm: new Float32Array(0), sampleRate: DEFAULT_SAMPLE_RATE });
  }

  const cacheKey = getCacheKey(trimmed, voice, speed);
  const cached = getCached(cacheKey);
  if (cached) return Promise.resolve(cached);

  // Deduplicate against an already running job (e.g. a prefetch promoted to foreground).
  // Keep lookahead prefetches queued so a promoted clip doesn't truncate the pipeline.
  if (activeJob?.cacheKey === cacheKey) {
    return attachWaiter(activeJob, priority, options);
  }

  const queuedMatch = queue.find((job) => job.cacheKey === cacheKey);
  if (queuedMatch) {
    if (priority === 'foreground') {
      // Promote before dropping other prefetches so this job survives.
      queuedMatch.priority = 'foreground';
      dropQueuedPrefetches();
    }
    return attachWaiter(queuedMatch, priority, options);
  }

  if (priority === 'foreground') {
    dropQueuedPrefetches();
  }

  const job: PendingJob = {
    id: globalThis.crypto.randomUUID(),
    cacheKey,
    text: trimmed,
    voice,
    speed,
    quality: qualityMode,
    priority,
    waiters: [],
  };
  const promise = attachWaiter(job, priority, options);
  queue.push(job);
  pumpQueue();
  return promise;
}

export function getCachedKokoroClip(
  text: string,
  voice: KokoroVoiceId,
  speed: number
): KokoroAudioClip | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return getCached(getCacheKey(trimmed, voice, speed));
}

export function synthesizeWithKokoro(
  text: string,
  voice: KokoroVoiceId,
  speed: number,
  options?: KokoroSynthesizeOptions
): Promise<KokoroAudioClip> {
  return enqueueSynthesis(text, voice, speed, 'foreground', options);
}

/**
 * Low-priority background prefetch for an upcoming sentence. No-ops until the
 * model is already loaded so we never trigger an unwanted download. Returns
 * the clip promise when a prefetch was started (or already cached) so callers
 * can schedule it gaplessly the moment it becomes available.
 */
export function prefetchKokoro(
  text: string,
  voice: KokoroVoiceId,
  speed: number
): Promise<KokoroAudioClip | null> | undefined {
  if (!modelReady || !isKokoroSupported()) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const cacheKey = getCacheKey(trimmed, voice, speed);
  const cached = getCached(cacheKey);
  if (cached) return Promise.resolve(cached);
  return enqueueSynthesis(trimmed, voice, speed, 'prefetch').catch(() => null);
}

/** True once the shared ~200 MB Supertonic ONNX files are stored in Cache Storage. */
export async function isKokoroModelCached(): Promise<boolean> {
  try {
    if (typeof caches === 'undefined') return false;
    if (!(await caches.has(MODEL_CACHE_NAME))) return false;
    const cache = await caches.open(MODEL_CACHE_NAME);
    const requests = await cache.keys();
    return requests.some(
      (request) =>
        request.url.includes('Supertonic-3-ONNX') && request.url.includes('.onnx')
    );
  } catch {
    return false;
  }
}

/**
 * Drop the in-memory model/clip caches and the browser Cache Storage entries so
 * the next neural synthesis starts fresh (~200 MB redownload).
 */
export async function clearKokoroCache(): Promise<void> {
  const err = createAbortError();
  if (activeJob) {
    const job = activeJob;
    activeJob = null;
    rejectJobWaiters(job, err);
  }
  while (queue.length > 0) {
    rejectJobWaiters(queue.shift()!, err);
  }
  if (kokoroWorker) {
    kokoroWorker.terminate();
    kokoroWorker = null;
  }
  modelReady = false;
  clipCache.clear();
  try {
    if (typeof caches !== 'undefined') {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (name) =>
              name === MODEL_CACHE_NAME ||
              name === VOICE_CACHE_NAME ||
              /transformers|supertonic/i.test(name)
          )
          .map((name) => caches.delete(name))
      );
    }
  } catch {
    // Quota or private mode: in-memory caches are already cleared.
  }
}
