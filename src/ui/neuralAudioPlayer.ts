/**
 * Minimal Web Audio playback controller for synthesized PCM clips from the
 * Kokoro worker. Supports synchronous user-gesture unlock, pause/resume with
 * accurate offset tracking, and periodic progress reporting.
 */

export interface NeuralAudioCallbacks {
  onEnded: () => void;
  onProgress?: (fraction: number) => void;
  onError?: (err: Error) => void;
}

const PROGRESS_INTERVAL_MS = 80;

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

export class NeuralAudioPlayer {
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  private callbacks: NeuralAudioCallbacks | null = null;
  private generation = 0;
  private startedAt = 0;
  private pausedOffset = 0;
  private isPaused = false;
  private progressTimer: number | null = null;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor = getAudioContextCtor();
      if (!Ctor) throw new Error('AudioContext is unavailable for neural playback');
      this.ctx = new Ctor();
    }
    return this.ctx;
  }

  /**
   * Call synchronously inside a user-gesture handler (`start`, `resume`) so
   * browsers allow Web Audio playback after async synthesis completes.
   */
  unlock(): void {
    try {
      const ctx = this.ensureContext();
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      // Play a 1-sample silent buffer inside the user gesture so Chrome/Safari/iOS
      // reliably unlock audio output before long async synthesis finishes.
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // Errors surface cleanly when play() runs.
    }
  }

  play(pcm: Float32Array, sampleRate: number, callbacks: NeuralAudioCallbacks): void {
    this.stop();
    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch (err) {
      callbacks.onError?.(err instanceof Error ? err : new Error('Audio playback failed'));
      return;
    }

    if (pcm.length === 0) {
      callbacks.onEnded();
      return;
    }

    const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
    // Copy via a Float32Array view backed by a regular ArrayBuffer for TS lib compatibility.
    const samples = new Float32Array(pcm.length);
    samples.set(pcm);
    buffer.copyToChannel(samples, 0);

    this.buffer = buffer;
    this.callbacks = callbacks;
    this.pausedOffset = 0;
    this.isPaused = false;

    if (ctx.state === 'suspended') {
      const gen = this.generation;
      void ctx
        .resume()
        .then(() => {
          if (gen !== this.generation || this.isPaused || this.buffer !== buffer) return;
          this.startFrom(0);
        })
        .catch((err) => {
          if (gen !== this.generation || this.isPaused || this.buffer !== buffer) return;
          callbacks.onError?.(err instanceof Error ? err : new Error('AudioContext resume failed'));
        });
      return;
    }

    this.startFrom(0);
  }

  private startFrom(offset: number): void {
    const ctx = this.ctx;
    const buffer = this.buffer;
    const callbacks = this.callbacks;
    if (!ctx || !buffer || !callbacks) return;

    const gen = this.generation + 1;
    this.generation = gen;
    this.clearProgressTimer();

    const safeOffset = Math.max(0, Math.min(offset, Math.max(0, buffer.duration - 0.001)));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.onended = () => {
      if (gen !== this.generation || this.isPaused) return;
      this.clearProgressTimer();
      this.source = null;
      this.buffer = null;
      const done = this.callbacks;
      this.callbacks = null;
      done?.onEnded();
    };

    this.source = source;
    this.startedAt = ctx.currentTime - safeOffset;
    source.start(0, safeOffset);

    if (callbacks.onProgress && buffer.duration > 0) {
      callbacks.onProgress(Math.min(1, safeOffset / buffer.duration));
      this.progressTimer = window.setInterval(() => {
        if (gen !== this.generation || this.isPaused || !this.ctx || !this.buffer) return;
        const elapsed = Math.max(0, this.ctx.currentTime - this.startedAt);
        const fraction = Math.min(1, elapsed / this.buffer.duration);
        callbacks.onProgress?.(fraction);
      }, PROGRESS_INTERVAL_MS);
    }
  }

  pause(): void {
    if (this.isPaused || !this.source || !this.ctx || !this.buffer) return;
    this.isPaused = true;
    this.generation += 1;
    this.clearProgressTimer();
    this.pausedOffset = Math.max(
      0,
      Math.min(this.buffer.duration, this.ctx.currentTime - this.startedAt)
    );
    try {
      this.source.stop();
    } catch {
      // Source may already have ended.
    }
    this.source.disconnect();
    this.source = null;
  }

  resume(): void {
    if (!this.isPaused || !this.buffer || !this.callbacks) return;
    this.unlock();
    this.isPaused = false;
    if (this.pausedOffset >= this.buffer.duration) {
      const done = this.callbacks;
      this.stop();
      done?.onEnded();
      return;
    }
    this.startFrom(this.pausedOffset);
  }

  stop(): void {
    this.generation += 1;
    this.isPaused = false;
    this.clearProgressTimer();
    if (this.source) {
      try {
        this.source.stop();
      } catch {
        // Source may already have ended or not started.
      }
      this.source.disconnect();
      this.source = null;
    }
    this.buffer = null;
    this.callbacks = null;
    this.pausedOffset = 0;
    this.startedAt = 0;
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }
}
