import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import { sentenceIndexAt, splitSentences, wordStartAt, type TextSpan } from './readAloudText';

export type ReadAloudRate = 0.8 | 0.9 | 1 | 1.1 | 1.25 | 1.4 | 1.5 | 1.75 | 2;
export type ReadAloudStatus = 'idle' | 'playing' | 'paused';

/** Finer speed steps than a single large jump, so system voices stay natural. */
export const READ_ALOUD_RATES: readonly ReadAloudRate[] = [
  0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.5, 1.75, 2,
];
export const READ_ALOUD_PITCH_MIN = 0.8;
export const READ_ALOUD_PITCH_MAX = 1.2;
export const READ_ALOUD_PITCH_DEFAULT = 1;

const RATE_KEY = 'marge:read-aloud-rate';
const PITCH_KEY = 'marge:read-aloud-pitch';
const VOICE_KEY = 'marge:read-aloud-voice';
const VOICE_TUNES_KEY = 'marge:read-aloud-voice-tunes';
const LEGACY_KEYS = ['marge:read-aloud-quality', 'marge:read-aloud-download-consent'];
const PITCH_RESTART_DEBOUNCE_MS = 180;
const PREVIEW_TEXT =
  'The night was quiet, and the old lighthouse stood alone above the harbor.';

interface VoiceTune {
  rate: number;
  pitch: number;
}

type VoiceTuneMap = Record<string, VoiceTune>;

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
    // Private mode or a full quota: the chosen settings last for the session.
  }
}

function isReadAloudRate(value: number): value is ReadAloudRate {
  return READ_ALOUD_RATES.includes(value as ReadAloudRate);
}

function loadRate(): ReadAloudRate {
  const raw = Number(readStored(RATE_KEY));
  // Accept legacy rates (0.8/1/1.25/1.5/2 are all in the new cycle).
  return isReadAloudRate(raw) ? raw : 1;
}

export function clampReadAloudPitch(value: number): number {
  if (!Number.isFinite(value)) return READ_ALOUD_PITCH_DEFAULT;
  const clamped = Math.min(READ_ALOUD_PITCH_MAX, Math.max(READ_ALOUD_PITCH_MIN, value));
  return Math.round(clamped * 100) / 100;
}

function loadPitch(): number {
  const stored = readStored(PITCH_KEY);
  return stored === null ? READ_ALOUD_PITCH_DEFAULT : clampReadAloudPitch(Number(stored));
}

function loadVoiceURI(): string {
  const stored = readStored(VOICE_KEY);
  if (!stored) return '';
  // Neural voices were removed; fall back to the system default voice.
  if (stored.startsWith('supertonic:') || stored.startsWith('kokoro:') || stored.startsWith('piper:')) {
    return '';
  }
  return stored;
}

function loadVoiceTunes(): VoiceTuneMap {
  const raw = readStored(VOICE_TUNES_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: VoiceTuneMap = {};
    for (const [uri, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const record = value as { rate?: unknown; pitch?: unknown };
      const rate = Number(record.rate);
      const pitch = clampReadAloudPitch(Number(record.pitch));
      if (isReadAloudRate(rate)) out[uri] = { rate, pitch };
    }
    return out;
  } catch {
    return {};
  }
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

/** Higher-quality voices are ranked first in the selector. */
export function systemVoiceScore(voice: SpeechSynthesisVoice): number {
  const name = voice.name.toLowerCase();
  let score = 0;
  if (/natural|neural/.test(name)) score += 100;
  if (/enhanced|premium/.test(name)) score += 60;
  if (/google/.test(name)) score += 40;
  if (!voice.localService) score += 20;
  if (voice.localService) score += 5;
  if (voice.default) score += 1;
  return score;
}

export function isPreferredSystemVoice(voice: SpeechSynthesisVoice): boolean {
  return systemVoiceScore(voice) >= 20;
}

export function sortSystemVoices(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return [...voices].sort(
    (a, b) => systemVoiceScore(b) - systemVoiceScore(a) || a.name.localeCompare(b.name)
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

interface UseReadAloudOptions {
  doc: CanonicalDocument | null;
  /** Called as the voice reaches each word, when the voice reports word boundaries. */
  onWord?: (blockIndex: number, charIndex: number) => void;
}

/** Where speech is: a block (by position in `doc.blocks`), a sentence, and where in it. */
interface Cursor {
  position: number;
  sentence: number;
  from: number;
}

/**
 * Read-aloud powered by the browser's system speech synthesis, with voice,
 * speed, pitch and per-voice tuning controls.
 */
export function useReadAloud({ doc, onWord }: UseReadAloudOptions) {
  const [supported] = useState(() => speechSupported());
  const [status, setStatusState] = useState<ReadAloudStatus>('idle');
  const [activeRange, setActiveRange] = useState<ReadAloudRange | null>(null);
  const [rate, setRateState] = useState<ReadAloudRate>(loadRate);
  const [pitch, setPitchState] = useState<number>(loadPitch);
  const [voiceURI, setVoiceURIState] = useState<string>(loadVoiceURI);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [previewing, setPreviewing] = useState(false);

  const docRef = useRef(doc);
  docRef.current = doc;
  const onWordRef = useRef(onWord);
  onWordRef.current = onWord;
  const statusRef = useRef<ReadAloudStatus>('idle');
  const cursorRef = useRef<Cursor | null>(null);
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const pitchRef = useRef(pitch);
  pitchRef.current = pitch;
  const voiceURIRef = useRef(voiceURI);
  voiceURIRef.current = voiceURI;
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const tunesRef = useRef<VoiceTuneMap>(loadVoiceTunes());
  const sequenceRef = useRef(0);
  const mountedRef = useRef(true);
  const sentenceCacheRef = useRef(new Map<CanonicalBlock, TextSpan[]>());
  const pitchRestartTimerRef = useRef<number | null>(null);
  const previewingRef = useRef(false);
  const pausedUtteranceLiveRef = useRef(false);

  const clearPitchTimer = useCallback(() => {
    if (pitchRestartTimerRef.current !== null) {
      window.clearTimeout(pitchRestartTimerRef.current);
      pitchRestartTimerRef.current = null;
    }
  }, []);

  const setStatus = useCallback((next: ReadAloudStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const sentencesOf = useCallback((block: CanonicalBlock): TextSpan[] => {
    const cache = sentenceCacheRef.current;
    let spans = cache.get(block);
    if (!spans) {
      spans = splitSentences(block.text);
      cache.set(block, spans);
    }
    return spans;
  }, []);

  const finish = useCallback(() => {
    cursorRef.current = null;
    previewingRef.current = false;
    pausedUtteranceLiveRef.current = false;
    setPreviewing(false);
    setActiveRange(null);
    setStatus('idle');
  }, [setStatus]);

  const saveVoiceTune = useCallback((uri: string, nextRate: number, nextPitch: number) => {
    if (!isReadAloudRate(nextRate)) return;
    const tunes = { ...tunesRef.current, [uri]: { rate: nextRate, pitch: nextPitch } };
    tunesRef.current = tunes;
    writeStored(VOICE_TUNES_KEY, JSON.stringify(tunes));
  }, []);

  const applyVoiceTune = useCallback((uri: string) => {
    const tune = tunesRef.current[uri];
    if (!tune) return;
    if (isReadAloudRate(tune.rate)) {
      rateRef.current = tune.rate;
      setRateState(tune.rate);
      writeStored(RATE_KEY, String(tune.rate));
    }
    pitchRef.current = clampReadAloudPitch(tune.pitch);
    setPitchState(pitchRef.current);
    writeStored(PITCH_KEY, String(pitchRef.current));
  }, []);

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

  const applyUtteranceTune = useCallback((utterance: SpeechSynthesisUtterance) => {
    utterance.rate = rateRef.current;
    utterance.pitch = pitchRef.current;
    utterance.volume = 1;
    if (voiceURIRef.current) {
      const chosen = voicesRef.current.find((voice) => voice.voiceURI === voiceURIRef.current) ?? null;
      if (chosen) {
        utterance.voice = chosen;
        utterance.lang = chosen.lang;
      }
    }
  }, []);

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
      const synth = getSynth();
      if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
        finish();
        return;
      }

      const sequence = sequenceRef.current + 1;
      sequenceRef.current = sequence;
      clearPitchTimer();
      // Replacing the previous utterance fires its own end/error callback; the sequence
      // guard above keeps that callback from advancing the new one.
      previewingRef.current = false;
      setPreviewing(false);
      synth.cancel();

      const current = { ...cursor, from };
      cursorRef.current = current;
      setActiveRange({
        blockIndex: block.block_index,
        chapterIndex: block.chapter_index,
        start: from,
        end: span.end,
      });
      setStatus('playing');

      const utterance = new SpeechSynthesisUtterance(text);
      applyUtteranceTune(utterance);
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
    [advance, applyUtteranceTune, clearPitchTimer, finish, nextBlockCursor, sentencesOf, setStatus]
  );

  useEffect(() => {
    speakRef.current = speakAt;
  }, [speakAt]);

  // Clean up legacy neural-TTS preferences on mount.
  useEffect(() => {
    for (const key of LEGACY_KEYS) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore private mode.
      }
    }
    const storedVoice = readStored(VOICE_KEY);
    if (
      storedVoice &&
      (storedVoice.startsWith('supertonic:') ||
        storedVoice.startsWith('kokoro:') ||
        storedVoice.startsWith('piper:'))
    ) {
      writeStored(VOICE_KEY, '');
    }
  }, []);

  // Free the old ~200 MB Supertonic model from Cache Storage left by earlier builds.
  useEffect(() => {
    void (async () => {
      try {
        if (typeof caches === 'undefined') return;
        for (const name of await caches.keys()) {
          if (/supertonic/i.test(name)) await caches.delete(name);
        }
        if (await caches.has('transformers-cache')) {
          const cache = await caches.open('transformers-cache');
          const requests = await cache.keys();
          await Promise.all(
            requests
              .filter((request) => request.url.includes('Supertonic-3-ONNX'))
              .map((request) => cache.delete(request))
          );
        }
      } catch {
        // Cache Storage can be unavailable in private mode; nothing to clean.
      }
    })();
  }, []);

  // Voices load asynchronously in most browsers; the event fills the selector.
  useEffect(() => {
    const synth = getSynth();
    if (!synth) return;
    const load = () => {
      const list = Array.from(synth.getVoices());
      voicesRef.current = list;
      setVoices(sortSystemVoices(list));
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
    clearPitchTimer();
    previewingRef.current = false;
    setPreviewing(false);
    getSynth()?.cancel();
    finish();
  }, [clearPitchTimer, finish]);

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return;
    const synth = getSynth();
    if (!synth) return;
    pausedUtteranceLiveRef.current = !previewingRef.current;
    synth.pause();
    setStatus('paused');
  }, [setStatus]);

  const resume = useCallback(() => {
    if (statusRef.current !== 'paused') return;
    const synth = getSynth();
    if (!synth) return;
    if (!pausedUtteranceLiveRef.current && cursorRef.current && !previewingRef.current) {
      // A preview cancelled the paused utterance; restart the sentence instead of resuming silence.
      speakRef.current(cursorRef.current);
      return;
    }
    synth.resume();
    setStatus('playing');
  }, [setStatus]);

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
      if (!isReadAloudRate(next)) return;
      rateRef.current = next;
      setRateState(next);
      writeStored(RATE_KEY, String(next));
      saveVoiceTune(voiceURIRef.current, next, pitchRef.current);
      // A live utterance keeps its old speed, so restart the same sentence at the new rate.
      if (statusRef.current === 'playing' && cursorRef.current) {
        speakRef.current(cursorRef.current);
      }
    },
    [saveVoiceTune]
  );

  const cycleRate = useCallback(() => {
    const index = READ_ALOUD_RATES.indexOf(rateRef.current);
    setRate(READ_ALOUD_RATES[(index + 1) % READ_ALOUD_RATES.length]);
  }, [setRate]);

  const setPitch = useCallback(
    (next: number) => {
      const clamped = clampReadAloudPitch(next);
      if (clamped === pitchRef.current) return;
      pitchRef.current = clamped;
      setPitchState(clamped);
      writeStored(PITCH_KEY, String(clamped));
      saveVoiceTune(voiceURIRef.current, rateRef.current, clamped);
      if (statusRef.current === 'playing' && cursorRef.current && !previewingRef.current) {
        // Debounce slider drags so the sentence restarts once with the new pitch.
        clearPitchTimer();
        pitchRestartTimerRef.current = window.setTimeout(() => {
          pitchRestartTimerRef.current = null;
          if (statusRef.current === 'playing' && cursorRef.current && mountedRef.current) {
            speakRef.current(cursorRef.current);
          }
        }, PITCH_RESTART_DEBOUNCE_MS);
      }
    },
    [clearPitchTimer, saveVoiceTune]
  );

  const setVoice = useCallback(
    (uri: string) => {
      voiceURIRef.current = uri;
      setVoiceURIState(uri);
      writeStored(VOICE_KEY, uri);
      applyVoiceTune(uri);
      if (statusRef.current === 'playing' && cursorRef.current) {
        speakRef.current(cursorRef.current);
      }
    },
    [applyVoiceTune]
  );

  /** Speak a short sample with the current voice/rate/pitch, then restore reading. */
  const previewVoice = useCallback(() => {
    const synth = getSynth();
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') return;
    if (previewingRef.current) return;
    const wasPlaying = statusRef.current === 'playing';
    const savedCursor = cursorRef.current;
    const mySeq = sequenceRef.current + 1;
    sequenceRef.current = mySeq;
    clearPitchTimer();
    pausedUtteranceLiveRef.current = false;
    synth.cancel();
    previewingRef.current = true;
    setPreviewing(true);

    const utterance = new SpeechSynthesisUtterance(PREVIEW_TEXT);
    applyUtteranceTune(utterance);
    const restore = () => {
      if (mySeq !== sequenceRef.current || !mountedRef.current) return;
      previewingRef.current = false;
      setPreviewing(false);
      if (wasPlaying && savedCursor) speakRef.current(savedCursor);
    };
    utterance.onend = restore;
    utterance.onerror = (event) => {
      if (mySeq !== sequenceRef.current || !mountedRef.current) return;
      const reason = (event as SpeechSynthesisErrorEvent).error;
      if (reason === 'interrupted' || reason === 'canceled') return;
      restore();
    };
    synth.speak(utterance);
  }, [applyUtteranceTune, clearPitchTimer]);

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
      clearPitchTimer();
      previewingRef.current = false;
      getSynth()?.cancel();
    };
  }, [clearPitchTimer]);

  return {
    supported,
    status,
    activeBlockIndex: activeRange?.blockIndex ?? null,
    activeRange,
    rate,
    pitch,
    voices,
    voiceURI,
    previewing,
    start,
    pause,
    resume,
    stop,
    nextBlock,
    prevBlock,
    setRate,
    setPitch,
    setVoice,
    cycleRate,
    previewVoice,
  };
}
