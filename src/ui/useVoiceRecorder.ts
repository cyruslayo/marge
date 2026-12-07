import { useCallback, useEffect, useRef, useState } from 'react';
import { downsampleWaveformPeaks, synthesizeWavVoiceNote } from './readerHelpers';

export interface RecordedVoiceResult {
  buffer: ArrayBuffer;
  mimeType: string;
  durationMs: number;
  waveformPeaks: Uint8Array;
}

export type VoiceRecorderStatus = 'idle' | 'recording' | 'processing';

export function selectSupportedAudioMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/webm',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export function useVoiceRecorder() {
  const [status, setStatus] = useState<VoiceRecorderStatus>('idle');
  const [liveLevel, setLiveLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const peakSamplesRef = useRef<number[]>([]);
  const startedAtRef = useRef<number>(0);
  const mimeTypeRef = useRef<string>('audio/webm;codecs=opus');
  // Bumped by cancel and unmount, so a late permission grant does not open the mic.
  const attemptRef = useRef(0);

  const cleanupMedia = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    mediaRecorderRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      attemptRef.current += 1;
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const startRecording = useCallback(async (): Promise<boolean> => {
    setMicError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      setMicError('Microphone API unavailable in this browser.');
      return false;
    }

    const attempt = ++attemptRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (attempt !== attemptRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return false;
      }
      streamRef.current = stream;

      const mimeType = selectSupportedAudioMimeType();
      mimeTypeRef.current = mimeType || 'audio/webm';

      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];
      peakSamplesRef.current = [];

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

      if (AudioCtxCtor) {
        const ctx = new AudioCtxCtor();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        analyserRef.current = analyser;
      }

      startedAtRef.current = Date.now();
      setElapsedMs(0);
      setLiveLevel(0);
      setStatus('recording');
      recorder.start(100);

      const dataArray = analyserRef.current
        ? new Uint8Array(analyserRef.current.fftSize)
        : null;

      const tick = () => {
        if (!mediaRecorderRef.current || mediaRecorderRef.current.state !== 'recording') {
          return;
        }
        setElapsedMs(Date.now() - startedAtRef.current);

        if (analyserRef.current && dataArray) {
          analyserRef.current.getByteTimeDomainData(dataArray);
          let maxDev = 0;
          for (let i = 0; i < dataArray.length; i++) {
            const dev = Math.abs(dataArray[i] - 128) / 128;
            if (dev > maxDev) maxDev = dev;
          }
          const boosted = Math.min(1, maxDev * 2.2);
          setLiveLevel(boosted);
          peakSamplesRef.current.push(boosted);
        } else {
          const fallbackLevel = 0.25 + 0.15 * Math.sin(Date.now() / 160);
          setLiveLevel(fallbackLevel);
          peakSamplesRef.current.push(fallbackLevel);
        }

        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(tick);
      return true;
    } catch (err) {
      cleanupMedia();
      setStatus('idle');
      setMicError(
        err instanceof Error ? err.message : 'Microphone access was denied.'
      );
      return false;
    }
  }, [cleanupMedia]);

  const stopRecording = useCallback(async (): Promise<RecordedVoiceResult | null> => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') {
      cleanupMedia();
      setStatus('idle');
      return null;
    }

    setStatus('processing');
    const durationMs = Math.max(250, Date.now() - startedAtRef.current);

    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => {
        resolve(
          new Blob(chunksRef.current, {
            type: recorder.mimeType || mimeTypeRef.current,
          })
        );
      };
      recorder.stop();
    });

    const buffer = await blob.arrayBuffer();
    const waveformPeaks = downsampleWaveformPeaks(peakSamplesRef.current, 64);

    cleanupMedia();
    setLiveLevel(0);
    setStatus('idle');

    return {
      buffer,
      mimeType: blob.type || mimeTypeRef.current,
      durationMs,
      waveformPeaks,
    };
  }, [cleanupMedia]);

  const cancelRecording = useCallback(() => {
    attemptRef.current += 1;
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors on cancel
      }
    }
    cleanupMedia();
    chunksRef.current = [];
    peakSamplesRef.current = [];
    setLiveLevel(0);
    setElapsedMs(0);
    setStatus('idle');
  }, [cleanupMedia]);

  const simulateVoiceNote = useCallback((): RecordedVoiceResult => {
    return synthesizeWavVoiceNote(3);
  }, []);

  return {
    status,
    liveLevel,
    elapsedMs,
    micError,
    startRecording,
    stopRecording,
    cancelRecording,
    simulateVoiceNote,
  };
}
