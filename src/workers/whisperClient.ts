let whisperWorker: Worker | null = null;

function getWhisperWorker(): Worker {
  if (!whisperWorker) {
    whisperWorker = new Worker(new URL('./whisper.worker.ts', import.meta.url), {
      type: 'module',
    });
  }
  return whisperWorker;
}

export async function decodeAudioTo16kMono(buffer: ArrayBuffer): Promise<Float32Array> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('AudioContext is unavailable for local transcription');
  }
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(buffer.slice(0));
    const targetRate = 16000;
    const frameCount = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineAudioContext(1, frameCount, targetRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function transcribeWithLocalWhisper(
  audioBuffer: ArrayBuffer,
  onProgress?: (pct: number) => void
): Promise<string> {
  const pcm = await decodeAudioTo16kMono(audioBuffer);
  const worker = getWhisperWorker();
  const id = globalThis.crypto.randomUUID();

  return new Promise<string>((resolve, reject) => {
    const handleMessage = (event: MessageEvent<{
      id?: string;
      type?: string;
      progress?: number;
      ok?: boolean;
      text?: string;
      error?: string;
    }>) => {
      const msg = event.data;
      if (!msg || msg.id !== id) return;
      if (msg.type === 'progress' && typeof msg.progress === 'number') {
        onProgress?.(msg.progress);
        return;
      }
      if (msg.type === 'result') {
        worker.removeEventListener('message', handleMessage);
        if (msg.ok) resolve(msg.text ?? '');
        else reject(new Error(msg.error || 'Whisper transcription failed'));
      }
    };
    worker.addEventListener('message', handleMessage);
    worker.postMessage({ id, pcm }, [pcm.buffer]);
  });
}
