import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import {
  clearKokoroCache,
  getCachedKokoroClip,
  isKokoroModelCached,
  isKokoroSupported,
  prefetchKokoro,
  setKokoroQuality,
  synthesizeWithKokoro,
  type KokoroAudioClip,
  type KokoroProgressEvent,
  type KokoroQuality,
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
export type ReadAloudQuality = KokoroQuality;

/** The speed cycle: 1.0× -> 1.25× -> 1.5× -> 2.0× -> 0.8×. */
export const READ_ALOUD_RATES: readonly ReadAloudRate[] = [0.8, 1, 1.25, 1.5, 2];

const RATE_KEY = 'marge:read-aloud-rate';
const VOICE_KEY = 'marge:read-aloud-voice';
const QUALITY_KEY = 'marge:read-aloud-quality';
const DOWNLOAD_CONSENT_KEY = 'marge:read-aloud-download-consent';
const PREPARING_DELAY_MS = 150;
const PREFETCH_DELAY_MS = 250;
/** Sentences kept synthesized ahead of the one being read. */
const PREFETCH_LOOKAHEAD = 4;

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

function loadQuality(): ReadAloudQuality {
  return readStored(QUALITY_KEY) === 'fast' ? 'fast' : 'natural';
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
  setQuality?(quality: ReadAloudQuality): void;
  isModelCached?(): Promise<boolean>;
  clearCache?(): Promise<void>;
  createPlayer(): NeuralPlayerLike;
}

const DEFAULT_KOKORO_ADAPTER: KokoroEngineAdapter = {
  isSupported: isKokoroSupported,
  getCached: getCachedKokoroClip,
  synthesize: synthesizeWithKokoro,
  prefetch: prefetchKokoro,
  setQuality: setKokoroQuality,
  isModelCached: isKokoroModelCached,
  clearCache: clearKokoroCache,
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

interface PendingNeuralClip {
  clip: KokoroAudioClip;
  cursor: Cursor;
  blockIndex: number;
  from: number;
  text: string;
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
  const [quality, setQualityState] = useState<ReadAloudQuality>(loadQuality);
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
  const qualityRef = useRef(quality);
  qualityRef.current = quality;
  const voiceURIRef = useRef(voiceURI);
  voiceURIRef.current = voiceURI;
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const activeEngineRef = useRef<'kokoro' | 'speech' | null>(null);
  const neuralPlayerRef = useRef<NeuralPlayerLike | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const preparingTimerRef = useRef<number | null>(null);
  const prefetchTimerRef = useRef<number | null>(null);
  const pendingNeuralClipRef = useRef<PendingNeuralClip | null>(null);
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

  const clearPrefetchTimer = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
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

  const cancelInFlight = useCallback(() => {
    clearPreparingTimer();
    clearPrefetchTimer();
    pendingNeuralClipRef.current = null;
    gaplessTailRef.current = null;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    neuralPlayerRef.current?.stop();
    getSynth()?.cancel();
  }, [clearPrefetchTimer, clearPreparingTimer]);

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
    clearLoadingState();
    setActiveRange(null);
    setStatus('idle');
  }, [clearLoadingState, setStatus]);

  // The utterance callback needs to call back into speak; a ref keeps the cycle stable.
  const speakRef = useRef<(cursor: Cursor) => void>(() => {});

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

  const textForCursor = useCallback(
    (cursor: Cursor): string | null => {
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      if (!block || !isReadableBlock(block)) return null;
      const span = sentencesOf(block)[cursor.sentence];
      if (!span) return null;
      const from = Math.max(span.start, Math.min(cursor.from, span.end));
      const text = block.text.slice(from, span.end);
      return text.trim() ? text : null;
    },
    [sentencesOf]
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
      const { cursor, blockIndex, from, text } = pending;
      const block = docRef.current?.blocks[cursor.position];
      const span = block ? sentencesOf(block)[cursor.sentence] : undefined;
      cursorRef.current = cursor;
      setActiveRange({
        blockIndex,
        chapterIndex: block?.chapter_index ?? 0,
        start: from,
        end: span?.end ?? from + text.length,
      });
    },
    [sentencesOf]
  );

  const clipCallbacks = useCallback(
    (pending: PendingNeuralClip): NeuralAudioCallbacks => {
      const { cursor, blockIndex, from, text, sequence } = pending;
      return {
        onStart: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          announceClip(pending);
        },
        onEnded: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          // The next sentence is already scheduled on the Web Audio timeline; do not restart
          // playback at the boundary — let the pre-scheduled clip follow gaplessly.
          if (neuralPlayerRef.current?.hasScheduled?.()) return;
          advance(cursor);
        },
        onProgress: (fraction) => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          const charIndex = Math.min(Math.max(0, text.length - 1), Math.floor(fraction * text.length));
          onWordRef.current?.(blockIndex, from + charIndex);
        },
        onError: () => {
          if (sequence !== sequenceRef.current || !mountedRef.current) return;
          finish();
        },
      };
    },
    [advance, announceClip, finish]
  );

  const prefetchWindow = useCallback(
    (cursor: Cursor, voiceId: KokoroVoiceId, speed: number) => {
      let current: Cursor | null = cursor;
      for (let i = 0; i < PREFETCH_LOOKAHEAD; i += 1) {
        const next: Cursor | null = current ? peekNextCursor(current) : null;
        if (!next) break;
        const text = textForCursor(next);
        if (!text) break;
        kokoroRef.current.prefetch(text, voiceId, speed);
        current = next;
      }
    },
    [peekNextCursor, textForCursor]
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
        const next: Cursor | null = peekNextCursor(tail.cursor);
        if (!next) break;
        const text = textForCursor(next);
        if (!text) break;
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
        const block = docRef.current?.blocks[next.position];
        const span = block ? sentencesOf(block)[next.sentence] : undefined;
        if (!block || !span) break;
        const queuedPending: PendingNeuralClip = {
          clip,
          cursor: next,
          blockIndex: block.block_index,
          from: Math.max(span.start, Math.min(next.from, span.end)),
          text,
          voiceId: tail.voiceId,
          speed: tail.speed,
          sequence,
        };
        const queued = player.enqueue(clip.pcm, clip.sampleRate, clipCallbacks(queuedPending));
        if (!queued) break;
        gaplessTailRef.current = queuedPending;
        tail = queuedPending;
        added += 1;
        prefetchWindow(next, tail.voiceId, tail.speed);
      }
    },
    [clipCallbacks, getNeuralPlayer, peekNextCursor, prefetchWindow, sentencesOf, textForCursor]
  );

  useEffect(() => {
    tryExtendGaplessRef.current = tryExtendGapless;
  }, [tryExtendGapless]);

  const playNeuralClip = useCallback(
    (pending: PendingNeuralClip) => {
      const { clip, cursor, voiceId, speed, sequence } = pending;
      activeEngineRef.current = 'kokoro';
      const player = getNeuralPlayer();
      player.play(clip.pcm, clip.sampleRate, clipCallbacks(pending));
      gaplessTailRef.current = player.enqueue ? pending : null;

      // Delay prefetch slightly so rapid skips or voice switches cancel before spawning dead worker jobs.
      clearPrefetchTimer();
      prefetchTimerRef.current = window.setTimeout(() => {
        prefetchTimerRef.current = null;
        if (
          sequence !== sequenceRef.current ||
          !mountedRef.current ||
          statusRef.current !== 'playing'
        ) {
          return;
        }
        prefetchWindow(cursor, voiceId, speed);
        tryExtendGaplessRef.current(sequence);
      }, PREFETCH_DELAY_MS);
    },
    [clearPrefetchTimer, clipCallbacks, getNeuralPlayer, prefetchWindow]
  );

  const speakAt = useCallback(
    (cursor: Cursor) => {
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

        // Synchronous cache fast-path: play prefetched sentences on the exact same tick.
        const cached = kokoroRef.current.getCached?.(text, voiceId, speed) ?? null;
        if (cached) {
          clearLoadingState();
          playNeuralClip({
            clip: cached,
            cursor: current,
            blockIndex: block.block_index,
            from,
            text,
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
          .synthesize(text, voiceId, speed, {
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
              clip,
              cursor: current,
              blockIndex: block.block_index,
              from,
              text,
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
      } else {
        neuralPlayerRef.current?.resume();
        const tail = gaplessTailRef.current;
        if (tail) {
          prefetchWindow(tail.cursor, tail.voiceId, tail.speed);
          tryExtendGaplessRef.current(tail.sequence);
        }
      }
      return;
    }
    const synth = getSynth();
    if (!synth) return;
    synth.resume();
    setStatus('playing');
  }, [getNeuralPlayer, playNeuralClip, prefetchWindow, setStatus]);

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

  const setQuality = useCallback((next: ReadAloudQuality) => {
    if (next === qualityRef.current) return;
    qualityRef.current = next;
    setQualityState(next);
    writeStored(QUALITY_KEY, next);
    kokoroRef.current.setQuality?.(next);
    if (statusRef.current === 'playing' && cursorRef.current) {
      speakRef.current(cursorRef.current);
    }
  }, []);

  const toggleQuality = useCallback(() => {
    setQuality(qualityRef.current === 'natural' ? 'fast' : 'natural');
  }, [setQuality]);

  useEffect(() => {
    kokoroRef.current.setQuality?.(quality);
  }, [quality]);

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
      clearPrefetchTimer();
      pendingNeuralClipRef.current = null;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      neuralPlayerRef.current?.dispose();
      neuralPlayerRef.current = null;
      getSynth()?.cancel();
    };
  }, [clearPrefetchTimer, clearPreparingTimer]);

  return {
    supported,
    neuralSupported,
    kokoroVoices: neuralSupported ? KOKORO_VOICES : [],
    status,
    activeBlockIndex: activeRange?.blockIndex ?? null,
    activeRange,
    rate,
    quality,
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
    setQuality,
    toggleQuality,
    cycleRate,
    confirmDownload,
    declineDownload,
    clearVoiceCache,
  };
}
