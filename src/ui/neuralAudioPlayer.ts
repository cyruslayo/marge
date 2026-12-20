/**
 * Web Audio playback controller for synthesized PCM clips from the neural
 * TTS worker. Supports synchronous user-gesture unlock, pause/resume with
 * accurate offset tracking, sample-accurate gapless scheduling of queued
 * clips, and periodic progress reporting.
 */

export interface NeuralAudioCallbacks {
  /** Fired once when this clip actually becomes the audible one. */
  onStart?: () => void;
  onEnded: () => void;
  onProgress?: (fraction: number) => void;
  onError?: (err: Error) => void;
}

const PROGRESS_INTERVAL_MS = 80;

interface TimelineEntry {
  buffer: AudioBuffer;
  callbacks: NeuralAudioCallbacks;
  /** Offset into the buffer where scheduled playback starts (seconds). */
  offset: number;
  /** Remaining duration from `offset` to the end of the buffer (seconds). */
  duration: number;
  /** AudioContext time when this entry begins; 0 while unscheduled (paused). */
  startAt: number;
  endAt: number;
  source: AudioBufferSourceNode | null;
  startNotified: boolean;
}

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
  private entries: TimelineEntry[] = [];
  private timelineEnd = 0;
  private generation = 0;
  private isPaused = false;
  private progressTimer: number | null = null;
  private endedWhilePausedCallbacks: NeuralAudioCallbacks | null = null;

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

  private createBuffer(ctx: AudioContext, pcm: Float32Array, sampleRate: number): AudioBuffer {
    const buffer = ctx.createBuffer(1, pcm.length, sampleRate);
    // Copy via a Float32Array view backed by a regular ArrayBuffer for TS lib compatibility.
    const samples = new Float32Array(pcm.length);
    samples.set(pcm);
    buffer.copyToChannel(samples, 0);
    return buffer;
  }

  private createEntry(
    buffer: AudioBuffer,
    callbacks: NeuralAudioCallbacks,
    offset: number
  ): TimelineEntry {
    return {
      buffer,
      callbacks,
      offset,
      duration: Math.max(0, buffer.duration - offset),
      startAt: 0,
      endAt: 0,
      source: null,
      startNotified: false,
    };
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

    const buffer = this.createBuffer(ctx, pcm, sampleRate);
    const entry = this.createEntry(buffer, callbacks, 0);
    this.entries = [entry];

    if (ctx.state === 'suspended') {
      const gen = this.generation;
      void ctx
        .resume()
        .then(() => {
          if (gen !== this.generation || this.isPaused || !this.entries.includes(entry)) return;
          this.scheduleEntry(ctx, entry, ctx.currentTime);
          this.ensureProgressTimer();
        })
        .catch((err) => {
          if (gen !== this.generation || this.isPaused || !this.entries.includes(entry)) return;
          this.removeEntry(entry);
          callbacks.onError?.(err instanceof Error ? err : new Error('AudioContext resume failed'));
        });
      return;
    }

    this.scheduleEntry(ctx, entry, ctx.currentTime);
    this.ensureProgressTimer();
  }

  /**
   * Queue a clip to begin exactly when the currently scheduled timeline ends,
   * so consecutive sentences butt together with no audible gap. Returns false
   * when nothing is playing and the caller should use play() instead.
   */
  enqueue(pcm: Float32Array, sampleRate: number, callbacks: NeuralAudioCallbacks): boolean {
    const ctx = this.ctx;
    if (!ctx || pcm.length === 0) return false;
    if (this.isPaused) {
      if (this.entries.length === 0) return false;
      const buffer = this.createBuffer(ctx, pcm, sampleRate);
      this.entries.push(this.createEntry(buffer, callbacks, 0));
      return true;
    }
    if (this.entries.length === 0) return false;
    const buffer = this.createBuffer(ctx, pcm, sampleRate);
    const entry = this.createEntry(buffer, callbacks, 0);
    this.entries.push(entry);
    const when = Math.max(this.timelineEnd, ctx.currentTime);
    this.scheduleEntry(ctx, entry, when);
    this.ensureProgressTimer();
    return true;
  }

  /** True while any clip is playing or scheduled (including one about to start). */
  hasScheduled(): boolean {
    return this.entries.length > 0;
  }

  private scheduleEntry(ctx: AudioContext, entry: TimelineEntry, when: number): void {
    entry.startAt = when;
    entry.endAt = when + entry.duration;
    this.timelineEnd = Math.max(this.timelineEnd, entry.endAt);

    const source = ctx.createBufferSource();
    source.buffer = entry.buffer;
    source.connect(ctx.destination);
    const gen = this.generation;
    source.onended = () => {
      if (gen !== this.generation) return;
      if (entry.source !== source) return;
      entry.source = null;
      this.removeEntry(entry);
      entry.callbacks.onEnded();
    };
    entry.source = source;
    source.start(when, entry.offset);
  }

  private removeEntry(entry: TimelineEntry): void {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    if (this.entries.length === 0) {
      this.timelineEnd = 0;
      this.clearProgressTimer();
    }
  }

  pause(): void {
    if (this.isPaused || !this.ctx || this.entries.length === 0) return;
    this.isPaused = true;
    this.generation += 1;
    this.clearProgressTimer();

    const now = this.ctx.currentTime;
    const remaining: TimelineEntry[] = [];
    let lastCallbacks: NeuralAudioCallbacks | null = null;
    for (const entry of this.entries) {
      if (entry.source) {
        entry.source.onended = null;
        try {
          entry.source.stop();
        } catch {
          // Source may already have ended.
        }
        entry.source.disconnect();
        entry.source = null;
      }
      if (entry.startAt > 0 && now >= entry.endAt) {
        lastCallbacks = entry.callbacks;
        continue;
      }
      const consumed =
        entry.startAt > 0 ? Math.max(0, Math.min(entry.duration, now - entry.startAt)) : 0;
      entry.offset += consumed;
      entry.duration = Math.max(0, entry.duration - consumed);
      entry.startAt = 0;
      entry.endAt = 0;
      if (entry.duration > 0.001) {
        remaining.push(entry);
      } else {
        lastCallbacks = entry.callbacks;
      }
    }
    this.entries = remaining;
    this.timelineEnd = 0;
    if (remaining.length === 0) {
      this.endedWhilePausedCallbacks = lastCallbacks;
    }
  }

  resume(): void {
    if (!this.isPaused) return;
    this.isPaused = false;
    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch (err) {
      this.endedWhilePausedCallbacks?.onError?.(
        err instanceof Error ? err : new Error('Audio playback failed')
      );
      return;
    }
    this.unlock();

    if (this.entries.length === 0) {
      const done = this.endedWhilePausedCallbacks;
      this.endedWhilePausedCallbacks = null;
      done?.onEnded();
      return;
    }

    this.endedWhilePausedCallbacks = null;
    let cursor = ctx.currentTime + 0.02;
    for (const entry of this.entries) {
      this.scheduleEntry(ctx, entry, cursor);
      cursor += entry.duration;
    }
    this.timelineEnd = cursor;
    this.ensureProgressTimer();
  }

  stop(): void {
    this.generation += 1;
    this.isPaused = false;
    this.clearProgressTimer();
    for (const entry of this.entries) {
      if (entry.source) {
        entry.source.onended = null;
        try {
          entry.source.stop();
        } catch {
          // Source may already have ended or not started.
        }
        entry.source.disconnect();
        entry.source = null;
      }
    }
    this.entries = [];
    this.timelineEnd = 0;
    this.endedWhilePausedCallbacks = null;
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }

  private ensureProgressTimer(): void {
    if (this.progressTimer !== null) return;
    this.progressTimer = window.setInterval(() => this.tickProgress(), PROGRESS_INTERVAL_MS);
  }

  private tickProgress(): void {
    const ctx = this.ctx;
    if (!ctx || this.isPaused || this.entries.length === 0) return;
    const now = ctx.currentTime;

    for (const entry of this.entries) {
      if (!entry.startNotified && entry.startAt <= now + 0.01) {
        entry.startNotified = true;
        entry.callbacks.onStart?.();
      }
    }

    let active: TimelineEntry | null = null;
    for (const entry of this.entries) {
      if (entry.startAt <= now + 0.01) active = entry;
    }
    if (!active) active = this.entries[0] ?? null;
    if (!active?.callbacks.onProgress || active.buffer.duration <= 0) return;
    const elapsed = Math.max(0, Math.min(active.duration, now - active.startAt));
    const fraction = Math.min(1, (active.offset + elapsed) / active.buffer.duration);
    active.callbacks.onProgress(fraction);
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }
}
