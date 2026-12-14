import { useEffect, useMemo, useRef, useState } from 'react';
import { nextLocalHlcAbove } from '../core/hlc';
import type { VisibleAnnotation } from '../workers/rpcTypes';
import { transcribeWithLocalWhisper } from '../workers/whisperClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID, sniffAudioMimeType } from './readerHelpers';
import { cacheVoiceBlob, voiceBlobSource } from './voiceCache';

interface VoicePillProps {
  annotation: VisibleAnnotation;
}

interface VoiceMeta {
  mimeType?: string;
  durationMs?: number;
}

function parseVoiceMeta(bodyText?: string): VoiceMeta {
  if (!bodyText) return {};
  try {
    const parsed = JSON.parse(bodyText) as VoiceMeta;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Ignore non-JSON body_text
  }
  return {};
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const s = Math.round(seconds);
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/** Keyboard seek for the scrubber, or null for keys it does not handle. */
export function seekTarget(key: string, current: number, duration: number): number | null {
  const step: Record<string, number> = {
    ArrowLeft: current - 2,
    ArrowRight: current + 2,
    PageDown: current - 10,
    PageUp: current + 10,
    Home: 0,
    End: duration,
  };
  return key in step ? Math.max(0, Math.min(duration, step[key])) : null;
}

export function VoicePill({ annotation }: VoicePillProps) {
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [durationSec, setDurationSec] = useState<number>(() => {
    const meta = parseVoiceMeta(annotation.body_text);
    return meta.durationMs ? meta.durationMs / 1000 : 3;
  });
  const [error, setError] = useState<string | null>(null);
  // The local copy: from the annotation, or fetched on demand and then kept here.
  const [opfsPath, setOpfsPath] = useState<string | undefined>(annotation.audio_opfs_path);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [transcriptDraft, setTranscriptDraft] = useState(annotation.transcript_text ?? '');
  const [savedTranscript, setSavedTranscript] = useState(annotation.transcript_text ?? '');
  const [whisperProgress, setWhisperProgress] = useState<number | null>(null);

  useEffect(() => {
    setSavedTranscript(annotation.transcript_text ?? '');
    setTranscriptDraft(annotation.transcript_text ?? '');
  }, [annotation.transcript_text]);

  async function runLocalWhisper() {
    setError(null);
    setWhisperProgress(0);
    try {
      let path = opfsPath;
      if (!path && canDownload) {
        path = await cacheVoiceBlob(
          annotation.id,
          voiceBlobSource(annotation.id, annotation.audio_remote_url)
        );
        setOpfsPath(path);
      }
      if (!path) throw new Error('Audio file not cached locally');
      const { buffer } = await mediaClient.readAudioBlob(path);
      const text = await transcribeWithLocalWhisper(buffer, (pct) => setWhisperProgress(pct));
      if (text) {
        setSavedTranscript(text);
        setTranscriptDraft(text);
        setTranscriptOpen(true);
        const now = Date.now();
        await storageClient
          .saveAnnotation({
            ...annotation,
            sync_status: 'local',
            transcript_text: text,
            updated_at: now,
            hlc: nextLocalHlcAbove(annotation.hlc, now),
          })
          .catch(() => {});
      }
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && !navigator.onLine;
      if (offline) {
        setError(
          'You are offline and the ~40 MB on-device Whisper model has not been cached yet. Connect once to download it.'
        );
      } else {
        setError(err instanceof Error ? err.message : 'On-device transcription failed');
      }
    } finally {
      setWhisperProgress(null);
    }
  }

  async function saveTranscript() {
    const trimmed = transcriptDraft.trim();
    setSavedTranscript(trimmed);
    setEditingTranscript(false);
    const now = Date.now();
    await storageClient
      .saveAnnotation({
        ...annotation,
        sync_status: 'local',
        transcript_text: trimmed || undefined,
        updated_at: now,
        hlc: nextLocalHlcAbove(annotation.hlc, now),
      })
      .catch(() => {});
  }
  const canDownload =
    !opfsPath &&
    Boolean(annotation.audio_remote_url || annotation.group_id !== DEFAULT_GROUP_ID);

  useEffect(() => {
    setOpfsPath(annotation.audio_opfs_path);
  }, [annotation.audio_opfs_path]);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const bars = useMemo(() => {
    const peaks = annotation.waveform_peaks;
    if (peaks && peaks.length > 0) {
      return Array.from(peaks.slice(0, 64));
    }
    return new Array<number>(64).fill(64);
  }, [annotation.waveform_peaks]);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  async function ensureAudioLoaded(): Promise<HTMLAudioElement | null> {
    if (audioRef.current) return audioRef.current;

    setLoading(true);
    setError(null);
    let path = opfsPath;
    if (!path) {
      if (!canDownload) {
        setLoading(false);
        setError('Audio file not cached locally');
        return null;
      }
      // Circle memos are fetched on demand when they were not prefetched.
      try {
        path = await cacheVoiceBlob(annotation.id, voiceBlobSource(annotation.id, annotation.audio_remote_url));
        setOpfsPath(path);
      } catch {
        setLoading(false);
        setError('Could not download voice memo');
        return null;
      }
    }

    try {
      const { buffer } = await mediaClient.readAudioBlob(path);
      const meta = parseVoiceMeta(annotation.body_text);
      const mimeType = sniffAudioMimeType(buffer, meta.mimeType ?? 'audio/webm;codecs=opus');
      const blob = new Blob([buffer], { type: mimeType });
      const url = URL.createObjectURL(blob);
      blobUrlRef.current = url;

      const audio = new Audio(url);
      audio.addEventListener('loadedmetadata', () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          setDurationSec(audio.duration);
        }
      });
      audio.addEventListener('timeupdate', () => {
        if (audio.duration > 0) {
          setProgress(Math.min(1, audio.currentTime / audio.duration));
        }
      });
      audio.addEventListener('ended', () => {
        setPlaying(false);
        setProgress(0);
      });
      audio.addEventListener('error', () => {
        setPlaying(false);
        setError('Unable to decode voice memo');
      });

      audioRef.current = audio;
      return audio;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load audio');
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function togglePlay() {
    if (loading) return;
    if (playing && audioRef.current) {
      audioRef.current.pause();
      setPlaying(false);
      return;
    }
    const audio = await ensureAudioLoaded();
    if (!audio) return;
    try {
      await audio.play();
      setPlaying(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Playback blocked');
    }
  }

  const scrubbingPointerIdRef = useRef<number | null>(null);

  function scrubToClientX(el: HTMLDivElement, clientX: number) {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    audio.currentTime = ratio * audio.duration;
    setProgress(ratio);
  }

  function handleScrubPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    scrubbingPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if unsupported
    }
    scrubToClientX(e.currentTarget, e.clientX);
  }

  function handleScrubPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (scrubbingPointerIdRef.current !== e.pointerId) return;
    scrubToClientX(e.currentTarget, e.clientX);
  }

  function handleScrubPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    if (scrubbingPointerIdRef.current !== e.pointerId) return;
    scrubbingPointerIdRef.current = null;
  }

  async function handleScrubKeyDown(e: React.KeyboardEvent) {
    if (seekTarget(e.key, 0, 1) === null) return;
    // Keep arrows and page keys from also turning the reader's page.
    e.preventDefault();
    e.stopPropagation();
    const audio = await ensureAudioLoaded();
    if (!audio) return;
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : durationSec;
    const next = seekTarget(e.key, audio.currentTime, duration)!;
    audio.currentTime = next;
    setProgress(duration > 0 ? next / duration : 0);
  }

  const activeBars = Math.round(progress * bars.length);

  return (
    <div data-interactive="true" className="space-y-1.5">
      <div className="marge-field flex items-center gap-2.5 rounded-xl border px-3 py-2">
      <button
        type="button"
        onClick={togglePlay}
        disabled={loading}
        aria-label={playing ? 'Pause voice memo' : 'Play voice memo'}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-700 text-white transition-transform duration-100 ease-out hover:bg-amber-800 active:scale-95 disabled:opacity-50 cursor-pointer"
      >
        {loading ? (
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-t-transparent" />
        ) : playing ? (
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current">
            <rect x="3" y="2.5" width="3.5" height="11" rx="0.8" />
            <rect x="9.5" y="2.5" width="3.5" height="11" rx="0.8" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" className="h-4 w-4 fill-current translate-x-0.5">
            <path d="M4 2.8a.6.6 0 0 1 .9-.52l8.5 5.2a.6.6 0 0 1 0 1.04l-8.5 5.2A.6.6 0 0 1 4 13.2V2.8z" />
          </svg>
        )}
      </button>

      <div
        onPointerDown={handleScrubPointerDown}
        onPointerMove={handleScrubPointerMove}
        onPointerUp={handleScrubPointerUp}
        onPointerCancel={handleScrubPointerUp}
        style={{ touchAction: 'none' }}
        role="slider"
        aria-label="Voice memo scrubber"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        aria-valuetext={`${formatDuration(progress * durationSec)} of ${formatDuration(durationSec)}`}
        onKeyDown={(e) => void handleScrubKeyDown(e)}
        tabIndex={0}
        className="flex h-10 flex-1 items-center gap-[1.5px] cursor-pointer select-none"
      >
        {bars.map((peak, idx) => {
          const heightPct = Math.max(18, Math.round((peak / 255) * 100));
          const played = idx < activeBars;
          return (
            <span
              key={idx}
              style={{ height: `${heightPct}%` }}
              className={`flex-1 rounded-full transition-colors ${
                played ? 'bg-amber-700' : 'marge-track'
              }`}
            />
          );
        })}
      </div>

      {canDownload && !audioRef.current ? (
        <button
          type="button"
          onClick={togglePlay}
          disabled={loading}
          className="marge-hover shrink-0 rounded-lg px-2 text-[11px] font-semibold text-amber-800 disabled:opacity-60 cursor-pointer"
        >
          {loading ? 'Downloading…' : 'Download & play'}
        </button>
      ) : (
        <span className="marge-muted shrink-0 font-mono text-[11px]">
          {formatDuration(playing ? progress * durationSec : durationSec)}
        </span>
      )}

      {error && <span className="text-[11px] text-rose-600">{error}</span>}
      </div>

      {(savedTranscript || editingTranscript) ? (
        <div className="px-1 text-xs">
          {editingTranscript ? (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={transcriptDraft}
                onChange={(e) => setTranscriptDraft(e.target.value)}
                placeholder="Type transcript…"
                className="min-h-[32px] flex-1 rounded-lg border marge-field px-2 text-xs"
              />
              <button
                type="button"
                onClick={() => void saveTranscript()}
                className="min-h-[32px] rounded-lg px-2.5 text-xs font-medium marge-primary cursor-pointer"
              >
                Save
              </button>
            </div>
          ) : (
            <div>
              <button
                type="button"
                onClick={() => setTranscriptOpen((o) => !o)}
                className="text-[11px] font-medium marge-muted hover:underline cursor-pointer"
              >
                {transcriptOpen ? 'Hide transcript' : 'Show transcript'}
              </button>
              {transcriptOpen && (
                <div className="mt-1 flex items-start justify-between gap-2 rounded-lg border marge-field p-2 text-xs leading-relaxed">
                  <p className="select-text">{savedTranscript}</p>
                  <button
                    type="button"
                    onClick={() => setEditingTranscript(true)}
                    className="shrink-0 text-[11px] marge-muted hover:underline cursor-pointer"
                  >
                    Edit
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3 px-1">
          <button
            type="button"
            onClick={() => setEditingTranscript(true)}
            className="text-[11px] marge-muted hover:underline cursor-pointer"
          >
            + Add transcript
          </button>
          <button
            type="button"
            disabled={whisperProgress !== null}
            onClick={() => void runLocalWhisper()}
            className="text-[11px] font-medium text-amber-800 hover:underline disabled:opacity-50 cursor-pointer"
          >
            {whisperProgress !== null
              ? `Whisper (${whisperProgress}%)…`
              : 'Transcribe on device (Whisper)'}
          </button>
        </div>
      )}
    </div>
  );
}
