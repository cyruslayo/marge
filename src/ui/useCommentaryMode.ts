import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { mediaClient } from '../workers/workerClient';
import { sniffAudioMimeType } from './readerHelpers';
import { cacheVoiceBlob, voiceBlobSource } from './voiceCache';

export type CommentarySpeed = 1 | 1.25 | 1.5;

function playAmbientChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // Ignore audio context restriction
  }
}

export function useCommentaryMode(annotationsByBlock: Map<number, VisibleAnnotation[]>) {
  const [enabled, setEnabled] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<CommentarySpeed>(1);
  const [currentIndex, setCurrentIndex] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const queue = useMemo(() => {
    const list: VisibleAnnotation[] = [];
    for (const anns of annotationsByBlock.values()) {
      for (const ann of anns) {
        if (ann.type === 'voice') list.push(ann);
      }
    }
    return list.sort(
      (a, b) => a.local_block_index - b.local_block_index || a.created_at - b.created_at
    );
  }, [annotationsByBlock]);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setPlaying(false);
  }, []);

  useEffect(() => {
    if (!enabled) {
      stopAudio();
      setCurrentIndex(0);
    }
  }, [enabled, stopAudio]);

  useEffect(() => stopAudio, [stopAudio]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  }, [speed]);

  const playAt = useCallback(
    async (idx: number) => {
      stopAudio();
      const item = queue[idx];
      if (!item) {
        setPlaying(false);
        return;
      }
      setCurrentIndex(idx);
      let path = item.audio_opfs_path;
      if (!path) {
        try {
          path = await cacheVoiceBlob(
            item.id,
            voiceBlobSource(item.id, item.audio_remote_url)
          );
        } catch {
          return;
        }
      }
      try {
        const { buffer } = await mediaClient.readAudioBlob(path);
        const mime = sniffAudioMimeType(buffer, 'audio/webm;codecs=opus');
        const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
        blobUrlRef.current = url;
        const audio = new Audio(url);
        audio.playbackRate = speed;
        audioRef.current = audio;
        playAmbientChime();
        audio.addEventListener('ended', () => {
          if (idx + 1 < queue.length) {
            void playAt(idx + 1);
          } else {
            setPlaying(false);
          }
        });
        await audio.play();
        setPlaying(true);
      } catch {
        setPlaying(false);
      }
    },
    [queue, speed, stopAudio]
  );

  const togglePlay = useCallback(() => {
    if (playing && audioRef.current) {
      audioRef.current.pause();
      setPlaying(false);
      return;
    }
    if (audioRef.current) {
      void audioRef.current.play().then(() => setPlaying(true)).catch(() => {});
      return;
    }
    void playAt(currentIndex);
  }, [playing, playAt, currentIndex]);

  const nextTrack = useCallback(() => {
    if (currentIndex + 1 < queue.length) {
      void playAt(currentIndex + 1);
    }
  }, [currentIndex, queue.length, playAt]);

  const cycleSpeed = useCallback(() => {
    setSpeed((s) => (s === 1 ? 1.25 : s === 1.25 ? 1.5 : 1));
  }, []);

  return {
    enabled,
    setEnabled,
    playing,
    speed,
    queue,
    currentIndex,
    currentItem: queue[currentIndex] ?? null,
    togglePlay,
    nextTrack,
    cycleSpeed,
    stopAudio,
  };
}
