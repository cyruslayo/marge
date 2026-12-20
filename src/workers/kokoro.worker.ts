import { hfFetch } from './hfFetch';
import { inspectAndSanitizePcm } from './kokoroPcm';
import { encodePiperPhonemes, phonemizeForPiper } from './kokoroPhonemize';
import { kokoroVoiceMeta, type KokoroVoiceId } from './kokoroVoices';

interface PiperSynthesizeRequest {
  id: string;
  type: 'synthesize';
  text: string;
  voice: KokoroVoiceId;
  speed: number;
}

interface PiperVoiceConfig {
  audio?: { sample_rate?: number };
  espeak?: { voice?: string };
  inference?: {
    noise_scale?: number;
    length_scale?: number;
    noise_w?: number;
  };
  num_speakers?: number;
  phoneme_id_map: Record<string, number[]>;
}

interface ProgressPayload {
  progress: number;
  phase: 'downloading' | 'initializing';
  loadedBytes?: number;
  totalBytes?: number;
}

type ProgressReporter = (event: ProgressPayload) => void;
type OrtModule = typeof import('onnxruntime-web');
type OrtSession = Awaited<ReturnType<OrtModule['InferenceSession']['create']>>;

interface PiperRuntime {
  session: OrtSession;
  config: PiperVoiceConfig;
  ort: OrtModule;
}

const PIPER_BASE_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/main';
const PIPER_CACHE_NAME = 'marge-piper-voices-v1';
const DEFAULT_SAMPLE_RATE = 22050;

const runtimePromises = new Map<KokoroVoiceId, Promise<PiperRuntime>>();

async function openVoiceCache(): Promise<Cache | null> {
  try {
    if (typeof caches !== 'undefined') {
      return await caches.open(PIPER_CACHE_NAME);
    }
  } catch {
    // Private mode or restricted storage.
  }
  return null;
}

async function fetchJsonCached<T>(url: string, cache: Cache | null): Promise<T> {
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) return (await hit.json()) as T;
    } catch {
      // Ignore cache read errors.
    }
  }
  const response = await hfFetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download voice config (HTTP ${response.status})`);
  }
  if (cache) {
    try {
      await cache.put(url, response.clone());
    } catch {
      // Ignore quota errors.
    }
  }
  return (await response.json()) as T;
}

async function fetchBytesWithProgress(
  url: string,
  cache: Cache | null,
  onProgress: ProgressReporter
): Promise<Uint8Array<ArrayBuffer>> {
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        return new Uint8Array(buf);
      }
    } catch {
      // Ignore cache read errors.
    }
  }

  const response = await hfFetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download voice model (HTTP ${response.status})`);
  }

  const totalBytes = Number(response.headers.get('content-length') ?? '0') || 0;
  let bytes: Uint8Array<ArrayBuffer>;

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loadedBytes = 0;
    let lastReportedPct = -1;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      loadedBytes += value.byteLength;
      if (totalBytes > 0) {
        const pct = Math.min(99, Math.round((loadedBytes / totalBytes) * 100));
        if (pct !== lastReportedPct) {
          lastReportedPct = pct;
          onProgress({ progress: pct, phase: 'downloading', loadedBytes, totalBytes });
        }
      }
    }

    const merged = new ArrayBuffer(loadedBytes);
    bytes = new Uint8Array(merged);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buf = await response.arrayBuffer();
    bytes = new Uint8Array(buf);
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(bytes, {
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );
    } catch {
      // Quota or private mode: keep the session in memory for this tab.
    }
  }

  return bytes;
}

function getPiperRuntime(
  voiceId: KokoroVoiceId,
  onProgress: ProgressReporter
): Promise<PiperRuntime> {
  const existing = runtimePromises.get(voiceId);
  if (existing) return existing;

  const meta = kokoroVoiceMeta(voiceId);
  const configUrl = `${PIPER_BASE_URL}/${meta.modelPath}.onnx.json`;
  const modelUrl = `${PIPER_BASE_URL}/${meta.modelPath}.onnx`;

  const promise = (async () => {
    const [ort, cache] = await Promise.all([
      import('onnxruntime-web'),
      openVoiceCache(),
    ]);
    // Single-threaded WASM avoids SharedArrayBuffer / COOP requirements while
    // Piper VITS still synthesizes well faster than real-time.
    ort.env.wasm.numThreads = 1;

    const [config, modelBytes] = await Promise.all([
      fetchJsonCached<PiperVoiceConfig>(configUrl, cache),
      fetchBytesWithProgress(modelUrl, cache, onProgress),
    ]);

    onProgress({ progress: 100, phase: 'initializing' });
    const session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ['wasm'],
    });

    return { session, config, ort };
  })().catch((err) => {
    runtimePromises.delete(voiceId);
    throw err;
  });

  runtimePromises.set(voiceId, promise);
  return promise;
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

addEventListener('message', async (event: MessageEvent<PiperSynthesizeRequest>) => {
  const req = event.data;
  if (!req || req.type !== 'synthesize' || typeof req.id !== 'string') return;

  const reportProgress: ProgressReporter = (payload) => {
    postMessage({ id: req.id, type: 'progress', ...payload });
  };

  try {
    const meta = kokoroVoiceMeta(req.voice);
    const { session, config, ort } = await getPiperRuntime(req.voice, reportProgress);
    const sampleRate = config.audio?.sample_rate ?? DEFAULT_SAMPLE_RATE;

    const espeakVoice = config.espeak?.voice || meta.lang;
    const ipa = await phonemizeForPiper(req.text, espeakVoice);
    if (!ipa) {
      postMessage({
        id: req.id,
        type: 'result',
        ok: true,
        pcm: new Float32Array(0),
        sampleRate,
      });
      return;
    }

    const inputIds = encodePiperPhonemes(ipa, config.phoneme_id_map);
    const speed = Math.max(0.5, Math.min(2.5, req.speed || 1));
    const noiseScale = config.inference?.noise_scale ?? 0.667;
    const lengthScale = (config.inference?.length_scale ?? 1.0) / speed;
    const noiseW = config.inference?.noise_w ?? 0.8;

    const feeds: Record<string, InstanceType<OrtModule['Tensor']>> = {
      input: new ort.Tensor('int64', inputIds, [1, inputIds.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(inputIds.length)]), [1]),
      scales: new ort.Tensor('float32', new Float32Array([noiseScale, lengthScale, noiseW]), [3]),
    };
    if ((config.num_speakers ?? 1) > 1) {
      feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    }

    const results = await session.run(feeds);
    const outputTensor = results.output ?? Object.values(results)[0];
    const pcm = toTransferableFloat32(outputTensor?.data ?? []);
    const report = inspectAndSanitizePcm(pcm);

    if (!report.valid) {
      throw new Error('Piper produced silent or invalid audio');
    }

    postMessage(
      {
        id: req.id,
        type: 'result',
        ok: true,
        pcm,
        sampleRate,
      },
      { transfer: [pcm.buffer] }
    );
  } catch (err) {
    postMessage({
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : 'Piper speech synthesis failed',
    });
  }
});
