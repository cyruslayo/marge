import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanonicalBlock, CanonicalDocument } from '../core/types';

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
function isReadableBlock(block: CanonicalBlock): boolean {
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

interface UseReadAloudOptions {
  doc: CanonicalDocument | null;
}

/**
 * Offline read-aloud built on the browser's own speech synthesis. Speaks one block at a
 * time, advancing through readable text, and stops cleanly when the book closes or the
 * component unmounts. The chosen speed and voice are remembered on this device.
 */
export function useReadAloud({ doc }: UseReadAloudOptions) {
  const [supported] = useState(speechSupported);
  const [status, setStatusState] = useState<ReadAloudStatus>('idle');
  const [activeBlockIndex, setActiveBlockIndex] = useState<number | null>(null);
  const [rate, setRateState] = useState<ReadAloudRate>(loadRate);
  const [voiceURI, setVoiceURIState] = useState<string>(() => readStored(VOICE_KEY) ?? '');
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);

  const docRef = useRef(doc);
  docRef.current = doc;
  const statusRef = useRef<ReadAloudStatus>('idle');
  const positionRef = useRef(-1);
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const voiceURIRef = useRef(voiceURI);
  voiceURIRef.current = voiceURI;
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  // Bumped whenever speech is replaced or stopped, so stale callbacks stay silent.
  const sequenceRef = useRef(0);
  const mountedRef = useRef(true);

  const setStatus = useCallback((next: ReadAloudStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const finish = useCallback(() => {
    positionRef.current = -1;
    setActiveBlockIndex(null);
    setStatus('idle');
  }, [setStatus]);

  // The utterance callback needs to call back into speak; a ref keeps the cycle stable.
  const speakRef = useRef<(position: number) => void>(() => {});

  const speakAt = useCallback(
    (position: number) => {
      const synth = getSynth();
      const blocks = docRef.current?.blocks ?? [];
      const block = blocks[position];
      if (!synth || !block) {
        finish();
        return;
      }
      const text = block.text.trim();
      if (!isReadableBlock(block)) {
        const next = findReadable(blocks, position + 1, 1);
        if (next >= 0) speakRef.current(next);
        else finish();
        return;
      }

      const sequence = sequenceRef.current + 1;
      sequenceRef.current = sequence;
      // Replacing the previous utterance fires its own end/error callback; the sequence
      // guard above keeps that callback from advancing the new one.
      synth.cancel();

      positionRef.current = position;
      setActiveBlockIndex(block.block_index);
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

      utterance.onend = () => {
        if (sequence !== sequenceRef.current || !mountedRef.current) return;
        const next = findReadable(blocks, position + 1, 1);
        if (next >= 0) speakRef.current(next);
        else finish();
      };
      utterance.onerror = (event) => {
        if (sequence !== sequenceRef.current || !mountedRef.current) return;
        const reason = (event as SpeechSynthesisErrorEvent).error;
        if (reason === 'interrupted' || reason === 'canceled') return;
        finish();
      };

      synth.speak(utterance);
    },
    [finish, setStatus]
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

  const start = useCallback(
    (startBlockIndex: number) => {
      if (!supported) return;
      const blocks = docRef.current?.blocks;
      if (!blocks || blocks.length === 0) return;
      let position = blocks.findIndex((block) => block.block_index >= startBlockIndex);
      if (position < 0) position = blocks.length - 1;
      if (!isReadableBlock(blocks[position])) position = findReadable(blocks, position + 1, 1);
      if (position >= 0) speakAt(position);
    },
    [speakAt, supported]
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
    const blocks = docRef.current?.blocks ?? [];
    const next = findReadable(blocks, positionRef.current + 1, 1);
    if (next >= 0) speakAt(next);
  }, [speakAt, supported]);

  const prevBlock = useCallback(() => {
    if (!supported) return;
    const blocks = docRef.current?.blocks ?? [];
    const current = positionRef.current;
    const prev = findReadable(blocks, current - 1, -1);
    if (prev >= 0) speakAt(prev);
    else if (current >= 0) speakAt(current);
  }, [speakAt, supported]);

  const setRate = useCallback(
    (next: ReadAloudRate) => {
      rateRef.current = next;
      setRateState(next);
      writeStored(RATE_KEY, String(next));
      // A live utterance keeps its old speed, so restart the same block at the new rate.
      if (statusRef.current === 'playing' && positionRef.current >= 0) {
        speakRef.current(positionRef.current);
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
      if (statusRef.current === 'playing' && positionRef.current >= 0) {
        speakRef.current(positionRef.current);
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
    activeBlockIndex,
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
