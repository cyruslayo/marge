import { hfFetch } from './hfFetch';
import { inspectAndSanitizePcm } from './kokoroPcm';
import { phonemizeForKokoro } from './kokoroPhonemize';
import { kokoroVoiceMeta, type KokoroVoiceId } from './kokoroVoices';

interface KokoroSynthesizeRequest {
  id: string;
  type: 'synthesize';
  text: string;
  voice: KokoroVoiceId;
  speed: number;
}

const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const VOICE_BASE_URL =
  'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices';
const VOICE_CACHE_NAME = 'marge-kokoro-voices-v1';
const STYLE_DIM = 256;
const SAMPLE_RATE = 24000;
const MAX_PHONEME_TOKENS = 510;
const MAX_INPUT_IDS = MAX_PHONEME_TOKENS + 2;

type TransformersModule = typeof import('@huggingface/transformers');
type KokoroModel = Awaited<
  ReturnType<TransformersModule['StyleTextToSpeech2Model']['from_pretrained']>
>;
type KokoroTokenizer = Awaited<
  ReturnType<TransformersModule['AutoTokenizer']['from_pretrained']>
>;

interface KokoroRuntime {
  model: KokoroModel;
  tokenizer: KokoroTokenizer;
  Tensor: TransformersModule['Tensor'];
  device: 'webgpu' | 'wasm';
}

interface ExecutionConfig {
  device: 'webgpu' | 'wasm';
  dtype: 'fp32' | 'q8';
}

let runtimePromise: Promise<KokoroRuntime> | null = null;
let forceWasm = false;
const voiceCache = new Map<KokoroVoiceId, Float32Array>();

async function pickExecutionConfig(skipWebGpu: boolean): Promise<ExecutionConfig> {
  if (skipWebGpu) {
    return { device: 'wasm', dtype: 'q8' };
  }
  try {
    const nav = navigator as Navigator & {
      gpu?: {
        requestAdapter?: () => Promise<unknown | null>;
      };
    };
    const adapter = await nav.gpu?.requestAdapter?.();
    if (adapter) {
      // Kokoro-82M's vocoder overflows FP16 on WebGPU and produces silent NaN buffers.
      // Always use full precision (`fp32`) when running on WebGPU.
      return { device: 'webgpu', dtype: 'fp32' };
    }
  } catch {
    // Fall back to WASM when WebGPU probing fails.
  }
  return { device: 'wasm', dtype: 'q8' };
}

interface ProgressPayload {
  id: string;
  type: 'progress';
  progress: number;
  phase: 'downloading' | 'initializing';
  loadedBytes?: number;
  totalBytes?: number;
}

type ProgressReporter = (event: Omit<ProgressPayload, 'id' | 'type'>) => void;

async function getKokoroRuntime(onProgress: ProgressReporter): Promise<KokoroRuntime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const { StyleTextToSpeech2Model, AutoTokenizer, Tensor, env } = await import(
        '@huggingface/transformers'
      );
      env.allowLocalModels = false;
      env.fetch = hfFetch;

      const fileBytes = new Map<string, { loaded: number; total: number }>();
      let sentInitializing = false;
      const progress_callback = (info: unknown) => {
        const record = info as {
          file?: unknown;
          status?: unknown;
          loaded?: unknown;
          total?: unknown;
        } | null;
        if (!record) return;
        const key = typeof record.file === 'string' ? record.file : 'model';

        if (typeof record.total === 'number' && record.total > 0) {
          const prev = fileBytes.get(key);
          const loaded =
            record.status === 'done'
              ? record.total
              : typeof record.loaded === 'number'
                ? Math.min(record.loaded, record.total)
                : prev?.loaded ?? 0;
          fileBytes.set(key, { loaded, total: record.total });
        } else if (record.status === 'done') {
          const prev = fileBytes.get(key);
          if (prev) fileBytes.set(key, { loaded: prev.total, total: prev.total });
          if (key.endsWith('.onnx') && !sentInitializing) {
            sentInitializing = true;
            onProgress({ progress: 100, phase: 'initializing' });
          }
          return;
        } else {
          return;
        }

        let totalLoaded = 0;
        let totalBytes = 0;
        for (const entry of fileBytes.values()) {
          totalLoaded += entry.loaded;
          totalBytes += entry.total;
        }
        if (totalBytes <= 0) return;

        // Ignore tiny config/tokenizer JSON completions before the ONNX model reports bytes.
        if (totalBytes < 5_000_000) return;

        const pct = Math.min(100, Math.round((totalLoaded / totalBytes) * 100));
        if (pct >= 100 || (key.endsWith('.onnx') && record.status === 'done')) {
          if (!sentInitializing) {
            sentInitializing = true;
            onProgress({ progress: 100, phase: 'initializing', loadedBytes: totalLoaded, totalBytes });
          }
          return;
        }
        onProgress({
          progress: pct,
          phase: 'downloading',
          loadedBytes: totalLoaded,
          totalBytes,
        });
      };

      const config = await pickExecutionConfig(forceWasm);
      let activeDevice: 'webgpu' | 'wasm' = config.device;
      const tokenizerPromise = AutoTokenizer.from_pretrained(MODEL_ID);
      const modelPromise = StyleTextToSpeech2Model.from_pretrained(MODEL_ID, {
        dtype: config.dtype,
        device: config.device,
        progress_callback,
      }).catch((err) => {
        if (config.device !== 'webgpu') throw err;
        forceWasm = true;
        activeDevice = 'wasm';
        fileBytes.clear();
        sentInitializing = false;
        return StyleTextToSpeech2Model.from_pretrained(MODEL_ID, {
          dtype: 'q8',
          device: 'wasm',
          progress_callback,
        });
      });

      const [tokenizer, model] = await Promise.all([tokenizerPromise, modelPromise]);
      return { model, tokenizer, Tensor, device: activeDevice };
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
        // Quota or private mode: keep the embedding in memory for this session.
      }
    }
    response = fetched;
  }

  const embedding = new Float32Array(await response.arrayBuffer());
  voiceCache.set(voiceId, embedding);
  return embedding;
}

function clampInputIds(
  inputIds: InstanceType<TransformersModule['Tensor']>,
  TensorCtor: TransformersModule['Tensor']
): InstanceType<TransformersModule['Tensor']> {
  const len = inputIds.dims.at(-1) ?? 0;
  if (len <= MAX_INPUT_IDS) return inputIds;

  const raw = inputIds.data as BigInt64Array;
  const clamped = new BigInt64Array(MAX_INPUT_IDS);
  clamped[0] = 0n;
  clamped.set(raw.subarray(1, MAX_INPUT_IDS - 1), 1);
  clamped[MAX_INPUT_IDS - 1] = 0n;
  return new TensorCtor('int64', clamped, [1, MAX_INPUT_IDS]);
}

function toTransferableFloat32(data: unknown): Float32Array<ArrayBuffer> {
  if (data instanceof Float32Array) {
    const isStandalone = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength;
    if (isStandalone && data.buffer instanceof ArrayBuffer) {
      return data as Float32Array<ArrayBuffer>;
    }
    const copy = new Float32Array(data.length);
    copy.set(data);
    return copy;
  }
  return Float32Array.from(data as ArrayLike<number>);
}

async function runInference(
  runtime: KokoroRuntime,
  voiceData: Float32Array,
  voiceId: KokoroVoiceId,
  phonemes: string,
  speed: number
): Promise<Float32Array<ArrayBuffer>> {
  const encoded = runtime.tokenizer(phonemes, { truncation: true });
  const inputIds = clampInputIds(encoded.input_ids, runtime.Tensor);

  const maxRows = Math.floor(voiceData.length / STYLE_DIM);
  if (maxRows <= 0) {
    throw new Error(`Voice embedding for "${voiceId}" is empty or corrupted`);
  }
  const rawNumTokens = Math.max((inputIds.dims.at(-1) ?? 2) - 2, 0);
  const numTokens = Math.min(rawNumTokens, MAX_PHONEME_TOKENS - 1, maxRows - 1);
  const styleVec = voiceData.slice(numTokens * STYLE_DIM, (numTokens + 1) * STYLE_DIM);
  const styleTensor = new runtime.Tensor('float32', styleVec, [1, STYLE_DIM]);
  const speedTensor = new runtime.Tensor('float32', [speed], [1]);

  const output = (await runtime.model({
    input_ids: inputIds,
    style: styleTensor,
    speed: speedTensor,
  })) as Record<string, { data?: unknown } | undefined>;

  const tensor =
    output?.waveform ??
    output?.audio ??
    Object.values(output ?? {}).find((value) => value && value.data != null);

  return toTransferableFloat32(tensor?.data ?? []);
}

addEventListener('message', async (event: MessageEvent<KokoroSynthesizeRequest>) => {
  const req = event.data;
  if (!req || req.type !== 'synthesize' || typeof req.id !== 'string') return;

  const reportProgress: ProgressReporter = (event) => {
    postMessage({ id: req.id, type: 'progress', ...event });
  };

  try {
    let [runtime, voiceData] = await Promise.all([
      getKokoroRuntime(reportProgress),
      getVoiceEmbedding(req.voice),
    ]);

    const voiceMeta = kokoroVoiceMeta(req.voice);
    const phonemes = await phonemizeForKokoro(req.text, voiceMeta.lang);
    if (!phonemes) {
      postMessage({
        id: req.id,
        type: 'result',
        ok: true,
        pcm: new Float32Array(0),
        sampleRate: SAMPLE_RATE,
      });
      return;
    }

    let pcm = await runInference(runtime, voiceData, req.voice, phonemes, req.speed);
    let report = inspectAndSanitizePcm(pcm);

    if (!report.valid && runtime.device === 'webgpu') {
      console.warn('[kokoro] WebGPU produced invalid audio; falling back to WASM q8', report);
      forceWasm = true;
      runtimePromise = null;
      runtime = await getKokoroRuntime(reportProgress);
      pcm = await runInference(runtime, voiceData, req.voice, phonemes, req.speed);
      report = inspectAndSanitizePcm(pcm);
    }

    if (!report.valid) {
      throw new Error('Kokoro produced silent or invalid audio');
    }

    postMessage(
      {
        id: req.id,
        type: 'result',
        ok: true,
        pcm,
        sampleRate: SAMPLE_RATE,
      },
      { transfer: [pcm.buffer] }
    );
  } catch (err) {
    postMessage({
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : 'Kokoro speech synthesis failed',
    });
  }
});
