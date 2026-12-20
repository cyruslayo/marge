import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import {
  clearKokoroCache,
  getCachedKokoroClip,
  isKokoroModelCached,
  isKokoroSupported,
  prefetchKokoro,
  synthesizeWithKokoro,
  warmupKokoro,
  type KokoroAudioClip,
  type KokoroProgressEvent,
  type KokoroSynthesizeOptions,
} from '../workers/neuralTtsClient';
import {
  DEFAULT_KOKORO_VOICE_URI,
  KOKORO_VOICES,
  isKokoroVoiceURI,
  kokoroVoiceIdFromURI,
  type KokoroVoiceId,
} from '../workers/neuralTtsVoices';
import { NeuralAudioPlayer, type NeuralAudioCallbacks } from './neuralAudioPlayer';
import { sentenceIndexAt, splitSentences, wordStartAt, type TextSpan } from './readAloudText';

export type ReadAloudRate = 0.8 | 1 | 1.25 | 1.5 | 2;
export type ReadAloudStatus = 'idle' | 'playing' | 'paused';

/** The speed cycle: 1.0× -> 1.25× -> 1.5× -> 2.0× -> 0.8×. */
export const READ_ALOUD_RATES: readonly ReadAloudRate[] = [0.8, 1, 1.25, 1.5, 2];

const RATE_KEY = 'marge:read-aloud-rate';
const VOICE_KEY = 'marge:read-aloud-voice';
const DOWNLOAD_CONSENT_KEY = 'marge:read-aloud-download-consent';
const PREPARING_DELAY_MS = 150;
/** Utterances kept synthesized ahead of the one being read. */
const PREFETCH_LOOKAHEAD = 3;
/** Consecutive sentences are synthesized together up to Supertonic's chunk size. */
const UTTERANCE_MAX_CHARS = 260;
/**
 * Steady-state chunks aim for a constant amount of playback time at any rate:
 * fixed per-request model overhead is then amortized over the same audio
 * duration at 1x and 1.5x, while chunk character size grows with speed.
 */
const TARGET_CHUNK_PLAYBACK_SECONDS = 5.5;
const CHARS_PER_SECOND_AT_1X = 13.5;
const WORKER_SPEED_SCALE = 1.05;
const MIN_CHUNK_CHARS = 60;
/** Pre-roll at least this much audio before starting playback to stay gapless. */
const PREROLL_TARGET_SECONDS = 2.6;
const PREROLL_MAX_WAIT_MS = 5000;
const PRIME_POLL_MS = 40;

function chunkBudgetForSpeed(speed: number): number {
  const chars = Math.round(
    TARGET_CHUNK_PLAYBACK_SECONDS * CHARS_PER_SECOND_AT_1X * speed * WORKER_SPEED_SCALE
  );
  return Math.max(MIN_CHUNK_CHARS, Math.min(UTTERANCE_MAX_CHARS, chars));
}

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode or a full quota: the chosen voice simply lasts for the session.
  }
}

function loadRate(): ReadAloudRate {
  const raw = Number(readStored(RATE_KEY));
  return READ_ALOUD_RATES.includes(raw as ReadAloudRate) ? (raw as ReadAloudRate) : 1;
}

function getSynth(): SpeechSynthesis | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  return window.speechSynthesis;
}

function speechSupported(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
      getSynth() &&
      typeof window.SpeechSynthesisUtterance === 'function'
  );
}

function formatProgressMessage(event: KokoroProgressEvent): string {
  if (event.phase === 'initializing') {
    if (event.device === 'webgpu') return 'Initializing voice (GPU)…';
    if (event.device === 'wasm') return 'Initializing voice (CPU)…';
    return 'Initializing voice…';
  }
  if (event.totalBytes && event.totalBytes > 1_000_000 && typeof event.loadedBytes === 'number') {
    const loadedMb = Math.round(event.loadedBytes / (1024 * 1024));
    const totalMb = Math.round(event.totalBytes / (1024 * 1024));
    return `Downloading voice · ${loadedMb}/${totalMb} MB (${event.progress}%)`;
  }
  return `Downloading voice · ${event.progress}%`;
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError'
  );
}

/** Only prose-like blocks are spoken; images, dividers, tables and code are skipped. */
export function isReadableBlock(block: CanonicalBlock): boolean {
  if (!block.text || !block.text.trim()) return false;
  return block.kind !== 'image' && block.kind !== 'scene_break' && block.kind !== 'table' && block.kind !== 'pre';
}

function findReadable(
  blocks: CanonicalBlock[],
  from: number,
  direction: 1 | -1
): number {
  for (let i = from; i >= 0 && i < blocks.length; i += direction) {
    if (isReadableBlock(blocks[i])) return i;
  }
  return -1;
}

/** The stretch of a block being spoken now, as offsets into `block.text`. */
export interface ReadAloudRange {
  blockIndex: number;
  chapterIndex: number;
  start: number;
  end: number;
}

export interface NeuralPlayerLike {
  unlock(): void;
  play(pcm: Float32Array, sampleRate: number, callbacks: NeuralAudioCallbacks): void;
  /** Optional gapless scheduling: queue the next clip at the current timeline's end. */
  enqueue?(pcm: Float32Array, sampleRate: number, callbacks: NeuralAudioCallbacks): boolean;
  hasScheduled?(): boolean;
  pause(): void;
  resume(): void;
  stop(): void;
  dispose(): void;
}

export interface KokoroEngineAdapter {
  isSupported(): boolean;
  getCached?(text: string, voice: KokoroVoiceId, speed: number): KokoroAudioClip | null;
  synthesize(
    text: string,
    voice: KokoroVoiceId,
    speed: number,
    options?: KokoroSynthesizeOptions
  ): Promise<KokoroAudioClip>;
  prefetch(text: string, voice: KokoroVoiceId, speed: number): void | Promise<unknown>;
  isModelCached?(): Promise<boolean>;
  clearCache?(): Promise<void>;
  warmup?(voice: KokoroVoiceId): void;
  createPlayer(): NeuralPlayerLike;
}

const DEFAULT_KOKORO_ADAPTER: KokoroEngineAdapter = {
  isSupported: isKokoroSupported,
  getCached: getCachedKokoroClip,
  synthesize: synthesizeWithKokoro,
  prefetch: prefetchKokoro,
  isModelCached: isKokoroModelCached,
  clearCache: clearKokoroCache,
  warmup: warmupKokoro,
  createPlayer: () => new NeuralAudioPlayer(),
};

interface UseReadAloudOptions {
  doc: CanonicalDocument | null;
  /** Called as the voice reaches each word, when the voice reports word boundaries. */
  onWord?: (blockIndex: number, charIndex: number) => void;
  /** Optional adapter override used by unit tests. */
  kokoro?: KokoroEngineAdapter;
}

/** Where speech is: a block (by position in `doc.blocks`), a sentence, and where in it. */
interface Cursor {
  position: number;
  sentence: number;
  from: number;
}

interface Utterance {
  cursor: Cursor;
  /** Last sentence index included in this utterance. */
  endSentence: number;
  blockIndex: number;
  chapterIndex: number;
  /** Offset in the block where the utterance begins. */
  from: number;
  /** Offset in the block where the utterance ends. */
  end: number;
  text: string;
  /** Cursor of the next utterance, or null at the end of the book. */
  nextCursor: Cursor | null;
}

interface PendingNeuralClip extends Utterance {
  clip: KokoroAudioClip;
  voiceId: KokoroVoiceId;
  speed: number;
  sequence: number;
}

/**
 * Offline read-aloud powered by local Kokoro-82M neural TTS (running in a Web Worker with
 * automatic lookahead prefetching) and gracefully falling back to the browser's built-in
 * speech synthesis when a device voice is chosen or neural synthesis is unavailable.
 */
export function useReadAloud({ doc, onWord, kokoro }: UseReadAloudOptions) {
  const kokoroRef = useRef<KokoroEngineAdapter>(kokoro ?? DEFAULT_KOKORO_ADAPTER);
  kokoroRef.current = kokoro ?? DEFAULT_KOKORO_ADAPTER;

  const [neuralSupported] = useState(() => (kokoro ?? DEFAULT_KOKORO_ADAPTER).isSupported());
  const [supported] = useState(() => speechSupported() || (kokoro ?? DEFAULT_KOKORO_ADAPTER).isSupported());
  const [status, setStatusState] = useState<ReadAloudStatus>('idle');
  const [activeRange, setActiveRange] = useState<ReadAloudRange | null>(null);
  const [rate, setRateState] = useState<ReadAloudRate>(loadRate);
  const [voiceURI, setVoiceURIState] = useState<string>(() => {
    const stored = readStored(VOICE_KEY);
    if (stored !== null) {
      // Auto-migrate stale kokoro:* or piper:* preferences to Supertonic-3 default.
      if (stored.startsWith('kokoro:') || stored.startsWith('piper:')) {
        return DEFAULT_KOKORO_VOICE_URI;
      }
      return stored;
    }
    return (kokoro ?? DEFAULT_KOKORO_ADAPTER).isSupported() ? DEFAULT_KOKORO_VOICE_URI : '';
  });
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [loadingProgress, setLoadingProgress] = useState<number | null>(null);
  const [loadingMessage, setLoadingMessage] = useState<string | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [downloadPromptOpen, setDownloadPromptOpen] = useState(false);

  const docRef = useRef(doc);
  docRef.current = doc;
  const onWordRef = useRef(onWord);
  onWordRef.current = onWord;
  const statusRef = useRef<ReadAloudStatus>('idle');
  const cursorRef = useRef<Cursor | null>(null);
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const voiceURIRef = useRef(voiceURI);
  voiceURIRef.current = voiceURI;
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const activeEngineRef = useRef<'kokoro' | 'speech' | null>(null);
  const neuralPlayerRef = useRef<NeuralPlayerLike | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const preparingTimerRef = useRef<number | null>(null);
  const pendingNeuralClipRef = useRef<PendingNeuralClip | null>(null);
  const pendingStartRef = useRef<PendingNeuralClip | null>(null);
  const primeTimerRef = useRef<number | null>(null);
  const primeDeadlineRef = useRef(0);
  const startPlaybackNowRef = useRef<(pending: PendingNeuralClip) => void>(() => {});
  const downloadConsentRef = useRef(readStored(DOWNLOAD_CONSENT_KEY) === '1');
  const modelCachedRef = useRef(false);
  const pendingConsentRef = useRef<{ cursor: Cursor } | null>(null);
  // Last clip in the current gapless playback chain (playing or pre-scheduled).
  const gaplessTailRef = useRef<PendingNeuralClip | null>(null);
  const tryExtendGaplessRef = useRef<(sequence: number) => void>(() => {});
  // Bumped whenever speech is replaced or stopped, so stale callbacks stay silent.
  const sequenceRef = useRef(0);
  const mountedRef = useRef(true);
  const sentenceCacheRef = useRef(new Map<CanonicalBlock, TextSpan[]>());

  const getNeuralPlayer = useCallback((): NeuralPlayerLike => {
    if (!neuralPlayerRef.current) {
      neuralPlayerRef.current = kokoroRef.current.createPlayer();
    }
    return neuralPlayerRef.current;
  }, []);

  const clearPreparingTimer = useCallback(() => {
    if (preparingTimerRef.current !== null) {
      window.clearTimeout(preparingTimerRef.current);
      preparingTimerRef.current = null;
    }
  }, []);

  const clearPrimeTimer = useCallback(() => {
    if (primeTimerRef.current !== null) {
      window.clearInterval(primeTimerRef.current);
      primeTimerRef.current = null;
    }
  }, []);

  const clearLoadingState = useCallback(() => {
    clearPreparingTimer();
    setLoadingProgress(null);
    setLoadingMessage(null);
  }, [clearPreparingTimer]);

  useEffect(() => {
    const check = kokoroRef.current.isModelCached;
    if (!check) return;
    let cancelled = false;
    void check()
      .then((cached) => {
        if (!cancelled && cached) modelCachedRef.current = true;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Warm the already-cached model while the reader is idle when neural voice
  // is selected, so the Listen click only has to synthesize the first clip.
  useEffect(() => {
    if (!neuralSupported) return;
    const check = kokoroRef.current.isModelCached;
    const warmup = kokoroRef.current.warmup;
    if (!check || !warmup) return;
    const voiceId = kokoroVoiceIdFromURI(voiceURIRef.current);
    if (!voiceId) return;
    let cancelled = false;
    let timer: number | null = null;
    void check()
      .then((cached) => {
        if (cancelled || !cached) return;
        timer = window.setTimeout(() => {
          if (mountedRef.current && statusRef.current === 'idle') warmup(voiceId);
        }, 300);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [neuralSupported, voiceURI]);

  const cancelInFlight = useCallback(() => {
    clearPreparingTimer();
    clearPrimeTimer();
    pendingNeuralClipRef.current = null;
    pendingStartRef.current = null;
    gaplessTailRef.current = null;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    neuralPlayerRef.current?.stop();
    getSynth()?.cancel();
  }, [clearPrimeTimer, clearPreparingTimer]);

  const sentencesOf = useCallback((block: CanonicalBlock): TextSpan[] => {
    const cache = sentenceCacheRef.current;
    let spans = cache.get(block);
    if (!spans) {
      spans = splitSentences(block.text);
      cache.set(block, spans);
    }
    return spans;
  }, []);

  const setStatus = useCallback((next: ReadAloudStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const finish = useCallback(() => {
    cursorRef.current = null;
    activeEngineRef.current = null;
    pendingNeuralClipRef.current = null;
    pendingStartRef.current = null;
    clearPrimeTimer();
    clearLoadingState();
    setActiveRange(null);
    setStatus('idle');
  }, [clearLoadingState, clearPrimeTimer, setStatus]);

  // The utterance callback needs to call back into speak; a ref keeps the cycle stable.
  const speakRef = useRef<(cursor: Cursor, mergeFollowing?: boolean) => void>(() => {});

  /** The first sentence of the next readable block after `position`, if any. */
  const nextBlockCursor = useCallback(
    (position: number, direction: 1 | -1 = 1): Cursor | null => {
      const blocks = docRef.current?.blocks ?? [];
      for (let i = findReadable(blocks, position + direction, direction); i >= 0; ) {
        const spans = sentencesOf(blocks[i]);
        if (spans.length > 0) return { position: i, sentence: 0, from: spans[0].start };
        i = findReadable(blocks, i + direction, direction);
      }
      return null;
    },
    [sentencesOf]
  );

  /**
   * Build one synthesis request for the cursor's sentence plus, when requested,
   * as many consecutive sentences from the same block as fit in the current
   * speed's time-based chunk budget. Longer budgets at higher speeds keep the
   * fixed per-request cost amortized over the same amount of playback audio.
   */
  const buildUtterance = useCallback(
    (cursor: Cursor, mergeFollowing: boolean, speed: number): Utterance | null => {
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      if (!block || !isReadableBlock(block)) return null;
      const spans = sentencesOf(block);
      const first = spans[cursor.sentence];
      if (!first) return null;
      const from = Math.max(first.start, Math.min(cursor.from, first.end));
      if (!block.text.slice(from, first.end).trim()) return null;

      let endSentence = cursor.sentence;
      let end = first.end;
      if (mergeFollowing) {
        const budget = chunkBudgetForSpeed(speed);
        while (endSentence + 1 < spans.length) {
          const nextSpan = spans[endSentence + 1];
          if (nextSpan.end - from > budget) break;
          endSentence += 1;
          end = nextSpan.end;
        }
      }

      const text = block.text.slice(from, end);
      if (!text.trim()) return null;
      const nextCursor: Cursor | null =
        endSentence + 1 < spans.length
          ? {
              position: cursor.position,
              sentence: endSentence + 1,
              from: spans[endSentence + 1].start,
            }
          : nextBlockCursor(cursor.position);
      return {
        cursor: { position: cursor.position, sentence: cursor.sentence, from },
        endSentence,
        blockIndex: block.block_index,
        chapterIndex: block.chapter_index,
        from,
        end,
        text,
        nextCursor,
      };
    },
    [nextBlockCursor, sentencesOf]
  );

  const peekNextCursor = useCallback(
    (cursor: Cursor): Cursor | null => {
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      const spans = block ? sentencesOf(block) : [];
      return cursor.sentence + 1 < spans.length
        ? { position: cursor.position, sentence: cursor.sentence + 1, from: spans[cursor.sentence + 1].start }
        : nextBlockCursor(cursor.position);
    },
    [nextBlockCursor, sentencesOf]
  );

  const advance = useCallback(
    (cursor: Cursor) => {
      const following = peekNextCursor(cursor);
      if (following) speakRef.current(following);
      else finish();
    },
    [finish, peekNextCursor]
  );

  const speakWithWebSpeech = useCallback(
    (
      current: Cursor,
      block: CanonicalBlock,
      from: number,
      text: string,
      sequence: number
    ) => {
      const synth = getSynth();
      if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
        finish();
        return;
      }
      activeEngineRef.current = 'speech';
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = rateRef.current;
      const chosen =
        voiceURIRef.current && !isKokoroVoiceURI(voiceURIRef.current)
          ? voicesRef.current.find((voice) => voice.voiceURI === voiceURIRef.current) ?? null
          : null;
      if (chosen) {
        utterance.voice = chosen;
        utterance.lang = chosen.lang;
      }

      utterance.onboundary = (event) => {
        if (sequence !== sequenceRef.current || !mountedRef.current) return;
        if (event.name && event.name !== 'word') return;
        onWordRef.current?.(block.block_index, from + event.charIndex);
      };
      utterance.onend = () => {
        if (sequence !== sequenceRef.current || !mountedRef.current) return;
        advance(current);
      };
      utterance.onerror = (event) => {
        if (sequence !== sequenceRef.current || !mountedRef.current) return;
        const reason = (event as SpeechSynthesisErrorEvent).error;
        if (reason === 'interrupted' || reason === 'canceled') return;
        finish();
      };

      synth.speak(utterance);
    },
    [advance, finish]
  );

  const announceClip = useCallback(
    (pending: PendingNeuralClip) => {
      const block = docRef.current?.blocks[pending.cursor.position];
      const spans = block ? sentencesOf(block) : [];
      const span = spans[pending.cursor.sentence];
      cursorRef.current = pending.cursor;
      setActiveRange({
        blockIndex: pending.blockIndex,
        chapterIndex: pending.chapterIndex,
        start: pending.from,
        end: span?.end ?? pending.end,
      });
    },
    [sentencesOf]
  );

  const clipCallbacks = useCallback(
    (pending: PendingNeuralClip): NeuralAudioCallbacks => {
      const { cursor, blockIndex, from, text, endSentence, nextCursor, sequence } = pending;
      let activeSentence = cursor.sentence;
      return {
        onStart: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          activeSentence = cursor.sentence;
          announceClip(pending);
        },
        onEnded: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          // The next clip is already scheduled on the Web Audio timeline; do not restart
          // playback at the boundary — let the pre-scheduled clip follow gaplessly.
          if (neuralPlayerRef.current?.hasScheduled?.()) return;
          // Request the same merged utterance the prefetch pipeline used so a boundary miss
          // attaches to the in-flight prefetch instead of synthesizing a duplicate.
          if (nextCursor) speakRef.current(nextCursor, true);
          else finish();
        },
        onProgress: (fraction) => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          const charIndex = Math.min(Math.max(0, text.length - 1), Math.floor(fraction * text.length));
          const offset = from + charIndex;
          onWordRef.current?.(blockIndex, offset);

          if (activeSentence === endSentence) return;
          const block = docRef.current?.blocks[cursor.position];
          const spans = block ? sentencesOf(block) : [];
          let sentence = activeSentence;
          while (sentence < endSentence && offset >= (spans[sentence]?.end ?? offset + 1)) {
            sentence += 1;
          }
          if (sentence !== activeSentence) {
            activeSentence = sentence;
            const span = spans[sentence];
            if (span) {
              cursorRef.current = { position: cursor.position, sentence, from: span.start };
              setActiveRange({
                blockIndex,
                chapterIndex: pending.chapterIndex,
                start: span.start,
                end: span.end,
              });
            }
          }
        },
        onError: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          finish();
        },
      };
    },
    [announceClip, finish, sentencesOf]
  );

  const prefetchFromCursor = useCallback(
    (startCursor: Cursor | null, voiceId: KokoroVoiceId, speed: number) => {
      let current: Cursor | null = startCursor;
      for (let i = 0; i < PREFETCH_LOOKAHEAD && current; i += 1) {
        const utterance = buildUtterance(current, true, speed);
        if (!utterance) break;
        kokoroRef.current.prefetch(utterance.text, voiceId, speed);
        current = utterance.nextCursor;
      }
    },
    [buildUtterance]
  );

  const tryExtendGapless = useCallback(
    (sequence: number) => {
      if (
        sequence !== sequenceRef.current ||
        !mountedRef.current ||
        statusRef.current !== 'playing'
      ) {
        return;
      }
      const player = getNeuralPlayer();
      if (!player.enqueue) return;
      let tail: PendingNeuralClip | null = gaplessTailRef.current;
      if (!tail || tail.sequence !== sequence) return;

      let added = 0;
      while (added < PREFETCH_LOOKAHEAD) {
        const nextCursor = tail.nextCursor;
        if (!nextCursor) break;
        const utterance = buildUtterance(nextCursor, true, tail.speed);
        if (!utterance) break;
        const text = utterance.text;
        const clip = kokoroRef.current.getCached?.(text, tail.voiceId, tail.speed) ?? null;
        if (!clip) {
          const pending = kokoroRef.current.prefetch(text, tail.voiceId, tail.speed);
          if (pending && typeof (pending as Promise<unknown>).then === 'function') {
            const voiceId = tail.voiceId;
            const speed = tail.speed;
            void (pending as Promise<unknown>).then(
              () => {
                if (sequence !== sequenceRef.current) return;
                if (kokoroRef.current.getCached?.(text, voiceId, speed)) {
                  tryExtendGaplessRef.current(sequence);
                }
              },
              () => {}
            );
          }
          break;
        }
        const queuedPending: PendingNeuralClip = {
          ...utterance,
          clip,
          voiceId: tail.voiceId,
          speed: tail.speed,
          sequence,
        };
        const queued = player.enqueue(clip.pcm, clip.sampleRate, clipCallbacks(queuedPending));
        if (!queued) break;
        gaplessTailRef.current = queuedPending;
        tail = queuedPending;
        added += 1;
        prefetchFromCursor(tail.nextCursor, tail.voiceId, tail.speed);
      }
    },
    [buildUtterance, clipCallbacks, getNeuralPlayer, prefetchFromCursor]
  );

  useEffect(() => {
    tryExtendGaplessRef.current = tryExtendGapless;
  }, [tryExtendGapless]);

  const bufferedAheadSeconds = useCallback(
    (first: PendingNeuralClip): number => {
      let seconds = first.clip.pcm.length / first.clip.sampleRate;
      let cursor: Cursor | null = first.nextCursor;
      let guard = 0;
      while (cursor && guard < PREFETCH_LOOKAHEAD && seconds < PREROLL_TARGET_SECONDS) {
        const utterance = buildUtterance(cursor, true, first.speed);
        if (!utterance) break;
        const clip = kokoroRef.current.getCached?.(utterance.text, first.voiceId, first.speed);
        if (!clip) break;
        seconds += clip.pcm.length / clip.sampleRate;
        cursor = utterance.nextCursor;
        guard += 1;
      }
      return seconds;
    },
    [buildUtterance]
  );

  const startPlaybackNow = useCallback(
    (pending: PendingNeuralClip) => {
      clearPrimeTimer();
      pendingStartRef.current = null;
      activeEngineRef.current = 'kokoro';
      const player = getNeuralPlayer();
      player.play(pending.clip.pcm, pending.clip.sampleRate, clipCallbacks(pending));
      gaplessTailRef.current = player.enqueue ? pending : null;
      prefetchFromCursor(pending.nextCursor, pending.voiceId, pending.speed);
      tryExtendGaplessRef.current(pending.sequence);
    },
    [clearPrimeTimer, clipCallbacks, getNeuralPlayer, prefetchFromCursor]
  );

  useEffect(() => {
    startPlaybackNowRef.current = startPlaybackNow;
  }, [startPlaybackNow]);

  const primePlayback = useCallback(
    (pending: PendingNeuralClip) => {
      const ready = () => bufferedAheadSeconds(pending) >= PREROLL_TARGET_SECONDS;
      clearPrimeTimer();
      pendingStartRef.current = pending;
      prefetchFromCursor(pending.nextCursor, pending.voiceId, pending.speed);
      primeDeadlineRef.current = Date.now() + PREROLL_MAX_WAIT_MS;
      if (ready()) {
        startPlaybackNow(pending);
        return;
      }
      if (!mountedRef.current || !kokoroRef.current.getCached) {
        startPlaybackNow(pending);
        return;
      }
      const timer = window.setInterval(() => {
        if (pending.sequence !== sequenceRef.current || !mountedRef.current) {
          clearPrimeTimer();
          pendingStartRef.current = null;
          return;
        }
        if (statusRef.current !== 'playing') return;
        if (ready() || Date.now() >= primeDeadlineRef.current) {
          startPlaybackNow(pending);
        }
      }, PRIME_POLL_MS);
      primeTimerRef.current = timer;
    },
    [bufferedAheadSeconds, clearPrimeTimer, prefetchFromCursor, startPlaybackNow]
  );

  const playNeuralClip = useCallback(
    (pending: PendingNeuralClip) => {
      const player = getNeuralPlayer();
      const firstSeconds = pending.clip.pcm.length / pending.clip.sampleRate;
      if (statusRef.current === 'paused') {
        pendingStartRef.current = pending;
        return;
      }
      if (
        !player.enqueue ||
        !kokoroRef.current.getCached ||
        !pending.nextCursor ||
        firstSeconds >= PREROLL_TARGET_SECONDS
      ) {
        startPlaybackNow(pending);
        return;
      }
      primePlayback(pending);
    },
    [getNeuralPlayer, primePlayback, startPlaybackNow]
  );

  const speakAt = useCallback(
    (cursor: Cursor, mergeFollowing = false) => {
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      if (!block) {
        finish();
        return;
      }
      const spans = isReadableBlock(block) ? sentencesOf(block) : [];
      const span = spans[cursor.sentence];
      if (!span) {
        const next = nextBlockCursor(cursor.position);
        if (next) speakRef.current(next);
        else finish();
        return;
      }
      const from = Math.max(span.start, Math.min(cursor.from, span.end));
      const text = block.text.slice(from, span.end);
      if (!text.trim()) {
        advance(cursor);
        return;
      }

      const sequence = sequenceRef.current + 1;
      sequenceRef.current = sequence;
      // Replacing the previous utterance fires its own end/error callback; the sequence
      // guard above keeps that callback from advancing the new one.
      cancelInFlight();

      const current = { ...cursor, from };
      cursorRef.current = current;
      setEngineError(null);
      setActiveRange({
        blockIndex: block.block_index,
        chapterIndex: block.chapter_index,
        start: from,
        end: span.end,
      });
      setStatus('playing');

      const voiceId = neuralSupported ? kokoroVoiceIdFromURI(voiceURIRef.current) : null;
      if (voiceId) {
        activeEngineRef.current = 'kokoro';
        const player = getNeuralPlayer();
        player.unlock();

        const speed = rateRef.current;
        // Fresh starts/restarts use a single sentence for fast first audio; normal
        // lookahead prefetches merge consecutive sentences into one model request to
        // amortize per-request overhead.
        const utterance = buildUtterance(current, mergeFollowing, speed);
        if (!utterance) {
          advance(current);
          return;
        }
        const neuralText = utterance.text;

        // Synchronous cache fast-path: play prefetched clips on the exact same tick.
        const cached = kokoroRef.current.getCached?.(neuralText, voiceId, speed) ?? null;
        if (cached) {
          clearLoadingState();
          playNeuralClip({
            ...utterance,
            clip: cached,
            voiceId,
            speed,
            sequence,
          });
          return;
        }

        if (!downloadConsentRef.current && !modelCachedRef.current) {
          pendingConsentRef.current = { cursor: current };
          clearLoadingState();
          setStatus('paused');
          setDownloadPromptOpen(true);
          return;
        }

        const controller = new AbortController();
        abortControllerRef.current = controller;

        clearPreparingTimer();
        setLoadingProgress(null);
        setLoadingMessage(null);
        preparingTimerRef.current = window.setTimeout(() => {
          preparingTimerRef.current = null;
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          setLoadingMessage((prev) => prev ?? 'Preparing voice…');
        }, PREPARING_DELAY_MS);

        void kokoroRef.current
          .synthesize(neuralText, voiceId, speed, {
            signal: controller.signal,
            onProgress: (event) => {
              if (sequence !== sequenceRef.current || !mountedRef.current) return;
              clearPreparingTimer();
              setLoadingProgress(event.progress);
              setLoadingMessage(formatProgressMessage(event));
            },
          })
          .then((clip) => {
            if (sequence !== sequenceRef.current || !mountedRef.current || statusRef.current === 'idle') {
              return;
            }
            abortControllerRef.current = null;
            clearLoadingState();
            const pending: PendingNeuralClip = {
              ...utterance,
              clip,
              voiceId,
              speed,
              sequence,
            };
            if (statusRef.current === 'paused') {
              pendingNeuralClipRef.current = pending;
              return;
            }
            playNeuralClip(pending);
          })
          .catch((err) => {
            if (isAbortError(err)) return;
            if (sequence !== sequenceRef.current || !mountedRef.current || statusRef.current === 'idle') {
              return;
            }
            abortControllerRef.current = null;
            clearLoadingState();
            if (speechSupported()) {
              setEngineError('Neural voice unavailable · using device voice');
              speakWithWebSpeech(current, block, from, text, sequence);
            } else {
              setEngineError('Voice failed to load');
              finish();
            }
          });
        return;
      }

      clearLoadingState();
      speakWithWebSpeech(current, block, from, text, sequence);
    },
    [
      advance,
      buildUtterance,
      cancelInFlight,
      clearLoadingState,
      clearPreparingTimer,
      finish,
      getNeuralPlayer,
      neuralSupported,
      nextBlockCursor,
      playNeuralClip,
      sentencesOf,
      setStatus,
      speakWithWebSpeech,
    ]
  );

  useEffect(() => {
    speakRef.current = speakAt;
  }, [speakAt]);

  // Voices load asynchronously in most browsers; the event fills the selector.
  useEffect(() => {
    const synth = getSynth();
    if (!synth) return;
    const load = () => {
      const list = Array.from(synth.getVoices());
      voicesRef.current = list;
      setVoices(list);
    };
    load();
    synth.addEventListener('voiceschanged', load);
    return () => synth.removeEventListener('voiceschanged', load);
  }, []);

  /**
   * Start reading at a block, optionally part-way in (`charOffset` into `block.text`, such as
   * the first word visible on the page). A non-readable block starts at the next readable one.
   */
  const start = useCallback(
    (startBlockIndex: number, charOffset = 0) => {
      if (!supported) return;
      const blocks = docRef.current?.blocks;
      if (!blocks || blocks.length === 0) return;
      let position = blocks.findIndex((block) => block.block_index >= startBlockIndex);
      if (position < 0) position = blocks.length - 1;
      const exact = blocks[position].block_index === startBlockIndex;
      if (isReadableBlock(blocks[position])) {
        const spans = sentencesOf(blocks[position]);
        const offset = exact ? wordStartAt(blocks[position].text, charOffset) : 0;
        const sentence = sentenceIndexAt(spans, offset);
        if (sentence >= 0) {
          speakAt({ position, sentence, from: Math.max(offset, spans[sentence].start) });
          return;
        }
      }
      const next = nextBlockCursor(position);
      if (next) speakAt(next);
    },
    [nextBlockCursor, sentencesOf, speakAt, supported]
  );

  const stop = useCallback(() => {
    sequenceRef.current += 1;
    cancelInFlight();
    pendingConsentRef.current = null;
    setDownloadPromptOpen(false);
    setEngineError(null);
    finish();
  }, [cancelInFlight, finish]);

  const confirmDownload = useCallback(() => {
    try {
      window.localStorage.setItem(DOWNLOAD_CONSENT_KEY, '1');
    } catch {
      // Private mode: consent lasts for this session.
    }
    downloadConsentRef.current = true;
    setDownloadPromptOpen(false);
    const pending = pendingConsentRef.current;
    pendingConsentRef.current = null;
    if (pending) speakRef.current(pending.cursor);
  }, []);

  const declineDownload = useCallback(() => {
    setDownloadPromptOpen(false);
    const pending = pendingConsentRef.current;
    pendingConsentRef.current = null;
    voiceURIRef.current = '';
    setVoiceURIState('');
    writeStored(VOICE_KEY, '');
    if (pending) speakRef.current(pending.cursor);
  }, []);

  const clearVoiceCache = useCallback(() => {
    stop();
    modelCachedRef.current = false;
    void kokoroRef.current.clearCache?.().catch(() => {});
  }, [stop]);

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return;
    if (activeEngineRef.current === 'kokoro') {
      neuralPlayerRef.current?.pause();
    } else {
      getSynth()?.pause();
    }
    setStatus('paused');
  }, [setStatus]);

  const resume = useCallback(() => {
    if (statusRef.current !== 'paused') return;
    if (activeEngineRef.current === 'kokoro') {
      getNeuralPlayer().unlock();
      setStatus('playing');
      const pending = pendingNeuralClipRef.current;
      if (pending) {
        pendingNeuralClipRef.current = null;
        playNeuralClip(pending);
      } else if (pendingStartRef.current) {
        startPlaybackNowRef.current(pendingStartRef.current);
      } else {
        neuralPlayerRef.current?.resume();
        const tail = gaplessTailRef.current;
        if (tail) {
          prefetchFromCursor(tail.nextCursor, tail.voiceId, tail.speed);
          tryExtendGaplessRef.current(tail.sequence);
        }
      }
      return;
    }
    const synth = getSynth();
    if (!synth) return;
    synth.resume();
    setStatus('playing');
  }, [getNeuralPlayer, playNeuralClip, prefetchFromCursor, setStatus]);

  const nextBlock = useCallback(() => {
    if (!supported) return;
    const cursor = cursorRef.current;
    if (!cursor) return;
    const next = nextBlockCursor(cursor.position);
    if (next) speakAt(next);
  }, [nextBlockCursor, speakAt, supported]);

  const prevBlock = useCallback(() => {
    if (!supported) return;
    const cursor = cursorRef.current;
    if (!cursor) return;
    const prev = nextBlockCursor(cursor.position, -1);
    if (prev) speakAt(prev);
    else speakAt({ position: cursor.position, sentence: 0, from: 0 });
  }, [nextBlockCursor, speakAt, supported]);

  const setRate = useCallback(
    (next: ReadAloudRate) => {
      rateRef.current = next;
      setRateState(next);
      writeStored(RATE_KEY, String(next));
      // A live utterance keeps its old speed, so restart the same sentence at the new rate.
      if (statusRef.current === 'playing' && cursorRef.current) {
        speakRef.current(cursorRef.current);
      }
    },
    []
  );

  const cycleRate = useCallback(() => {
    const index = READ_ALOUD_RATES.indexOf(rateRef.current);
    setRate(READ_ALOUD_RATES[(index + 1) % READ_ALOUD_RATES.length]);
  }, [setRate]);

  const setVoice = useCallback(
    (uri: string) => {
      voiceURIRef.current = uri;
      setVoiceURIState(uri);
      writeStored(VOICE_KEY, uri);
      if (statusRef.current === 'playing' && cursorRef.current) {
        speakRef.current(cursorRef.current);
      }
    },
    []
  );

  // A new book (or leaving the reader) ends the current speech.
  const bookHash = doc?.cts_hash ?? null;
  const previousHashRef = useRef(bookHash);
  useEffect(() => {
    if (previousHashRef.current === bookHash) return;
    previousHashRef.current = bookHash;
    sentenceCacheRef.current = new Map();
    stop();
  }, [bookHash, stop]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sequenceRef.current += 1;
      clearPreparingTimer();
      clearPrimeTimer();
      pendingNeuralClipRef.current = null;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      neuralPlayerRef.current?.dispose();
      neuralPlayerRef.current = null;
      getSynth()?.cancel();
    };
  }, [clearPrimeTimer, clearPreparingTimer]);

  return {
    supported,
    neuralSupported,
    kokoroVoices: neuralSupported ? KOKORO_VOICES : [],
    status,
    activeBlockIndex: activeRange?.blockIndex ?? null,
    activeRange,
    rate,
    voices,
    voiceURI,
    loadingProgress,
    loadingMessage,
    engineError,
    downloadPromptOpen,
    start,
    pause,
    resume,
    stop,
    nextBlock,
    prevBlock,
    setRate,
    setVoice,
    cycleRate,
    confirmDownload,
    declineDownload,
    clearVoiceCache,
  };
}
