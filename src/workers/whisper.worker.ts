import { hfFetch } from './hfFetch';

interface WhisperRpcRequest {
  id: string;
  pcm: Float32Array;
}

type AsrPipeline = (
  audio: Float32Array,
  options?: Record<string, unknown>
) => Promise<{ text?: string }>;

let pipelinePromise: Promise<AsrPipeline> | null = null;

async function getTranscriber(
  onProgress: (pct: number) => void
): Promise<AsrPipeline> {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.allowLocalModels = false;
      env.fetch = hfFetch;
      const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
      const transcriber = await pipeline(
        'automatic-speech-recognition',
        'Xenova/whisper-tiny.en',
        {
          dtype: 'q8',
          device: hasWebGpu ? 'webgpu' : 'wasm',
          progress_callback: (info: unknown) => {
            const p = (info as { progress?: unknown } | null)?.progress;
            if (typeof p === 'number') {
              onProgress(Math.round(p));
            }
          },
        }
      );
      return transcriber as unknown as AsrPipeline;
    })().catch((err) => {
      pipelinePromise = null;
      throw err;
    });
  }
  return pipelinePromise;
}

addEventListener('message', async (event: MessageEvent<WhisperRpcRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'string' || !(req.pcm instanceof Float32Array)) return;

  try {
    const transcriber = await getTranscriber((progress) => {
      postMessage({ id: req.id, type: 'progress', progress });
    });
    const out = await transcriber(req.pcm, { chunk_length_s: 30 });
    postMessage({
      id: req.id,
      type: 'result',
      ok: true,
      text: typeof out?.text === 'string' ? out.text.trim() : '',
    });
  } catch (err) {
    postMessage({
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : 'Whisper transcription failed',
    });
  }
});
