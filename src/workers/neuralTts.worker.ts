import { hfFetch } from './hfFetch';
import { inspectAndSanitizePcm } from './neuralTtsPcm';
import { chunkTextForSupertonic, wrapSupertonicChunk } from './supertonicText';
import { type KokoroVoiceId } from './neuralTtsVoices';

interface SupertonicSynthesizeRequest {
  id: string;
  type: 'synthesize';
  text: string;
  voice: KokoroVoiceId;
  speed: number;
}

interface SupertonicWarmupRequest {
  id: string;
  type: 'warmup';
  voice: KokoroVoiceId;
}

interface ProgressPayload {
  progress: number;
  phase: 'downloading' | 'initializing';
  loadedBytes?: number;
  totalBytes?: number;
  device?: 'webgpu' | 'wasm';
}

type ProgressReporter = (event: ProgressPayload) => void;

type TtsPipeline = (
  text: string,
  options: {
    speaker_embeddings: Float32Array;
    num_inference_steps: number;
    speed: number;
  }
) => Promise<{ audio?: Float32Array; sampling_rate?: number }>;

interface SupertonicRuntime {
  synthesizer: TtsPipeline;
  device: 'webgpu' | 'wasm';
}

const MODEL_ID = 'open-world-group/Supertonic-3-ONNX';
const VOICE_BASE_URL =
  'https://huggingface.co/open-world-group/Supertonic-3-ONNX/resolve/main/voices';
const VOICE_CACHE_NAME = 'marge-supertonic-voices-v1';
const DEFAULT_SAMPLE_RATE = 44100;
const SUB_CHUNK_GAP_MS = 60;
// Match Supertonic's own default speaking rate (slightly livelier than 1.0).
const SPEED_SCALE = 1.05;

// Backend-adaptive denoising budget: WebGPU has headroom for full 5 steps, while
// WASM is ~1 thread and needs fewer steps to stay close to real time.
const STEPS_BY_DEVICE: Record<'webgpu' | 'wasm', number> = {
  webgpu: 5,
  wasm: 4,
};
// First clip after init uses a lower step count so playback starts sooner; the
// lookahead prefetch then catches up at the full natural quality.
const FAST_START_STEP_CAP: Record<'webgpu' | 'wasm', number> = {
  webgpu: 3,
  wasm: 2,
};

// Single shared runtime across all 10 voices — switching voices never reloads the model.
let runtimePromise: Promise<SupertonicRuntime> | null = null;
let forceWasm = false;
let hasSynthesized = false;
const voiceCache = new Map<KokoroVoiceId, Float32Array>();

async function pickExecutionConfig(skipWebGpu: boolean): Promise<{
  device: 'webgpu' | 'wasm';
  dtype:
    | 'fp16'
    | 'fp32'
    | { text_encoder: 'fp32'; latent_denoiser: 'q8'; voice_decoder: 'fp32' };
}> {
  if (!skipWebGpu) {
    try {
      const nav = navigator as Navigator & {
        gpu?: {
          requestAdapter?: () => Promise<{ features?: { has?: (name: string) => boolean } } | null>;
        };
      };
      const adapter = await nav.gpu?.requestAdapter?.();
      if (adapter) {
        return {
          device: 'webgpu',
          dtype: adapter.features?.has?.('shader-f16') ? 'fp16' : 'fp32',
        };
      }
    } catch {
      // Fall back to WASM mixed precision when WebGPU probing fails.
    }
  }
  return {
    device: 'wasm',
    dtype: {
      text_encoder: 'fp32',
      latent_denoiser: 'q8',
      voice_decoder: 'fp32',
    },
  };
}

function getSupertonicRuntime(onProgress: ProgressReporter): Promise<SupertonicRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.allowLocalModels = false;
      env.fetch = hfFetch;
      const onnxEnv = env.backends?.onnx;
      if (onnxEnv?.wasm) {
        // Single-threaded WASM avoids SharedArrayBuffer / COOP requirements.
        onnxEnv.wasm.numThreads = 1;
      }

      const config = await pickExecutionConfig(forceWasm);
      let activeDevice: 'webgpu' | 'wasm' = config.device;
      let synthesizer: unknown;

      // Deduplicate ONNX file bytes by basename so transformers.js never double-counts.
      const onnxBytes = new Map<string, { loaded: number; total: number }>();
      let sentInitializing = false;
      const progress_callback = (info: unknown) => {
        const record = info as {
          file?: unknown;
          status?: unknown;
          loaded?: unknown;
          total?: unknown;
        } | null;
        if (!record) return;
        const rawKey = typeof record.file === 'string' ? record.file : '';
        const fileName = rawKey.split('/').pop() ?? rawKey;
        if (!fileName.includes('.onnx')) return;

        if (typeof record.total === 'number' && record.total > 0) {
          const prev = onnxBytes.get(fileName);
          const loaded =
            record.status === 'done'
              ? record.total
              : typeof record.loaded === 'number'
                ? Math.min(record.loaded, record.total)
                : prev?.loaded ?? 0;
          onnxBytes.set(fileName, { loaded, total: record.total });
        } else if (record.status === 'done') {
          const prev = onnxBytes.get(fileName);
          if (prev) onnxBytes.set(fileName, { loaded: prev.total, total: prev.total });
        } else {
          return;
        }

        let totalLoaded = 0;
        let totalBytes = 0;
        for (const entry of onnxBytes.values()) {
          totalLoaded += entry.loaded;
          totalBytes += entry.total;
        }
        if (totalBytes <= 0) return;

        const pct = Math.min(100, Math.round((totalLoaded / totalBytes) * 100));
        // Only switch to "Initializing" once all 3 ONNX component files have finished (total > 120 MB).
        if (totalBytes > 120_000_000 && totalLoaded >= totalBytes) {
          if (!sentInitializing) {
            sentInitializing = true;
            onProgress({
              progress: 100,
              phase: 'initializing',
              loadedBytes: totalLoaded,
              totalBytes,
              device: activeDevice,
            });
          }
          return;
        }
        onProgress({
          progress: Math.min(99, pct),
          phase: 'downloading',
          loadedBytes: totalLoaded,
          totalBytes,
          device: activeDevice,
        });
      };

      try {
        synthesizer = await pipeline('text-to-speech', MODEL_ID, {
          device: config.device,
          dtype: config.dtype as unknown as 'fp32',
          progress_callback,
        });
      } catch (err) {
        if (config.device !== 'webgpu') throw err;
        console.warn('[supertonic] WebGPU init failed; falling back to WASM q8 denoiser', err);
        forceWasm = true;
        activeDevice = 'wasm';
        onnxBytes.clear();
        sentInitializing = false;
        synthesizer = await pipeline('text-to-speech', MODEL_ID, {
          device: 'wasm',
          dtype: {
            text_encoder: 'fp32',
            latent_denoiser: 'q8',
            voice_decoder: 'fp32',
          } as unknown as 'fp32',
          progress_callback,
        });
      }

      return { synthesizer: synthesizer as TtsPipeline, device: activeDevice };
    })().catch((err) => {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

async function getVoiceEmbedding(voiceId: KokoroVoiceId): Promise<Float32Array> {
  const inMemory = voiceCache.get(voiceId);
  if (inMemory) return inMemory;

  const url = `${VOICE_BASE_URL}/${voiceId}.bin`;
  let response: Response | undefined;
  let cache: Cache | null = null;

  try {
    if (typeof caches !== 'undefined') {
      cache = await caches.open(VOICE_CACHE_NAME);
      response = (await cache.match(url)) ?? undefined;
    }
  } catch {
    cache = null;
  }

  if (!response) {
    const fetched = await hfFetch(url);
    if (!fetched.ok) {
      throw new Error(`Failed to download voice "${voiceId}" (HTTP ${fetched.status})`);
    }
    if (cache) {
      try {
        await cache.put(url, fetched.clone());
      } catch {
        // Quota or private mode: keep the 52 KB embedding in memory.
      }
    }
    response = fetched;
  }

  const embedding = new Float32Array(await response.arrayBuffer());
  voiceCache.set(voiceId, embedding);
  return embedding;
}

function concatWaveforms(
  segments: Float32Array[],
  sampleRate: number
): Float32Array<ArrayBuffer> {
  if (segments.length === 0) return new Float32Array(0);
  if (segments.length === 1) {
    const single = segments[0];
    if (
      single.byteOffset === 0 &&
      single.byteLength === single.buffer.byteLength &&
      single.buffer instanceof ArrayBuffer
    ) {
      return single as Float32Array<ArrayBuffer>;
    }
    const copy = new Float32Array(single.length);
    copy.set(single);
    return copy;
  }

  const gapSamples = Math.round((sampleRate * SUB_CHUNK_GAP_MS) / 1000);
  let totalLength = 0;
  for (let i = 0; i < segments.length; i += 1) {
    totalLength += segments[i].length;
    if (i < segments.length - 1) totalLength += gapSamples;
  }

  const out = new Float32Array(totalLength);
  let offset = 0;
  for (let i = 0; i < segments.length; i += 1) {
    out.set(segments[i], offset);
    offset += segments[i].length + gapSamples;
  }
  return out;
}

function resolveSteps(runtime: SupertonicRuntime, fastStart: boolean): number {
  const steps = STEPS_BY_DEVICE[runtime.device];
  return fastStart ? Math.min(steps, FAST_START_STEP_CAP[runtime.device]) : steps;
}

async function synthesizeChunks(
  runtime: SupertonicRuntime,
  voiceData: Float32Array,
  chunks: string[],
  speed: number,
  steps: number
): Promise<{ pcm: Float32Array<ArrayBuffer>; sampleRate: number }> {
  const segments: Float32Array[] = [];
  let sampleRate = DEFAULT_SAMPLE_RATE;

  for (const chunk of chunks) {
    const out = await runtime.synthesizer(wrapSupertonicChunk(chunk, 'en'), {
      speaker_embeddings: voiceData,
      num_inference_steps: steps,
      speed,
    });
    if (typeof out?.sampling_rate === 'number' && out.sampling_rate > 0) {
      sampleRate = out.sampling_rate;
    }
    if (out?.audio instanceof Float32Array && out.audio.length > 0) {
      segments.push(out.audio);
    }
  }

  return { pcm: concatWaveforms(segments, sampleRate), sampleRate };
}

addEventListener(
  'message',
  async (event: MessageEvent<SupertonicSynthesizeRequest | SupertonicWarmupRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'string') return;

  const reportProgress: ProgressReporter = (payload) => {
    postMessage({ id: req.id, type: 'progress', ...payload });
  };

  if (req.type === 'warmup') {
    try {
      // Pay runtime/model initialization cost while the reader is idle so the
      // first Listen click only has to synthesize, not load the model.
      await Promise.all([getSupertonicRuntime(reportProgress), getVoiceEmbedding(req.voice)]);
    } catch {
      // A later synthesize request will retry and surface the error to the UI.
    }
    return;
  }

  if (req.type !== 'synthesize') return;

  try {
    const chunks = chunkTextForSupertonic(req.text, 260);
    if (chunks.length === 0) {
      postMessage({
        id: req.id,
        type: 'result',
        ok: true,
        pcm: new Float32Array(0),
        sampleRate: DEFAULT_SAMPLE_RATE,
      });
      return;
    }

    let [runtime, voiceData] = await Promise.all([
      getSupertonicRuntime(reportProgress),
      getVoiceEmbedding(req.voice),
    ]);

    const speed = Math.max(0.75, Math.min(2.0, (req.speed || 1.0) * SPEED_SCALE));
    const fastStart = !hasSynthesized;
    let steps = resolveSteps(runtime, fastStart);
    let result = await synthesizeChunks(runtime, voiceData, chunks, speed, steps);
    let report = inspectAndSanitizePcm(result.pcm);

    if (!report.valid && runtime.device === 'webgpu') {
      console.warn('[supertonic] WebGPU produced invalid audio; falling back to WASM q8 denoiser', report);
      forceWasm = true;
      runtimePromise = null;
      runtime = await getSupertonicRuntime(reportProgress);
      steps = resolveSteps(runtime, fastStart);
      result = await synthesizeChunks(runtime, voiceData, chunks, speed, steps);
      report = inspectAndSanitizePcm(result.pcm);
    }

    if (!report.valid) {
      throw new Error('Supertonic produced silent or invalid audio');
    }

    hasSynthesized = true;
    postMessage(
      {
        id: req.id,
        type: 'result',
        ok: true,
        pcm: result.pcm,
        sampleRate: result.sampleRate,
      },
      { transfer: [result.pcm.buffer] }
    );
  } catch (err) {
    postMessage({
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : 'Supertonic speech synthesis failed',
    });
  }
  }
);
