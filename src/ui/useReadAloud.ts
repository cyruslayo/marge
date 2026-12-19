import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';
import { sentenceIndexAt, splitSentences, wordStartAt, type TextSpan } from './readAloudText';

export type ReadAloudRate = 0.8 | 1 | 1.25 | 1.5 | 2;
export type ReadAloudStatus = 'idle' | 'playing' | 'paused';

/** The speed cycle: 1.0× -> 1.25× -> 1.5× -> 2.0× -> 0.8×. */
export const READ_ALOUD_RATES: readonly ReadAloudRate[] = [0.8, 1, 1.25, 1.5, 2];

const RATE_KEY = 'marge:read-aloud-rate';
const VOICE_KEY = 'marge:read-aloud-voice';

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
 * Offline read-aloud built on the browser's own speech synthesis. Speaks one sentence at a
 * time, advancing through readable text, and stops cleanly when the book closes or the
 * component unmounts. Sentence-sized utterances let the reader follow exactly what is being
 * said (and avoid engines that drop long utterances). The chosen speed and voice are
 * remembered on this device.
 */
export function useReadAloud({ doc, onWord }: UseReadAloudOptions) {
  const [supported] = useState(speechSupported);
  const [status, setStatusState] = useState<ReadAloudStatus>('idle');
  const [activeRange, setActiveRange] = useState<ReadAloudRange | null>(null);
  const [rate, setRateState] = useState<ReadAloudRate>(loadRate);
  const [voiceURI, setVoiceURIState] = useState<string>(() => readStored(VOICE_KEY) ?? '');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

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
  // Bumped whenever speech is replaced or stopped, so stale callbacks stay silent.
  const sequenceRef = useRef(0);
  const mountedRef = useRef(true);
  const sentenceCacheRef = useRef(new Map<CanonicalBlock, TextSpan[]>());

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
    setActiveRange(null);
    setStatus('idle');
  }, [setStatus]);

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

  const advance = useCallback(
    (cursor: Cursor) => {
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      const spans = block ? sentencesOf(block) : [];
      const following =
        cursor.sentence + 1 < spans.length
          ? { position: cursor.position, sentence: cursor.sentence + 1, from: spans[cursor.sentence + 1].start }
          : nextBlockCursor(cursor.position);
      if (following) speakRef.current(following);
      else finish();
    },
    [finish, nextBlockCursor, sentencesOf]
  );

  const speakAt = useCallback(
    (cursor: Cursor) => {
      const synth = getSynth();
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[cursor.position];
      if (!synth || !block) {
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
      utterance.rate = rateRef.current;
      const chosen = voiceURIRef.current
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
    [advance, finish, nextBlockCursor, sentencesOf, setStatus]
  );

  useEffect(() => {
    speakRef.current = speakAt;
  }, [speakAt]);

  // Voices load asynchronously in most browsers; the event fills the selector.
  useEffect(() => {
    if (!supported) return;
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
  }, [supported]);

  /**
   * Start reading at a block, optionally part-way in (`charOffset` into `block.text`, such as
   * the first word visible on the page). A non-readable block starts at the next readable one.
   */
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
    getSynth()?.cancel();
    finish();
  }, [finish]);

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return;
    getSynth()?.pause();
    setStatus('paused');
  }, [setStatus]);

  const resume = useCallback(() => {
    if (statusRef.current !== 'paused') return;
    const synth = getSynth();
    if (!synth) return;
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
      getSynth()?.cancel();
    };
  }, []);

  return {
    supported,
    status,
    activeBlockIndex: activeRange?.blockIndex ?? null,
    activeRange,
    rate,
    voices,
    voiceURI,
    start,
    pause,
    resume,
    stop,
    nextBlock,
    prevBlock,
    setRate,
    setVoice,
    cycleRate,
  };
}
