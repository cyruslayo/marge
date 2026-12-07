import { useEffect, useRef, useState } from 'react';
import type { Annotation } from '../core/types';
import { mediaClient, storageClient } from '../workers/workerClient';
import {
  CURRENT_USER_ID,
  DEFAULT_GROUP_ID,
  computeKeyboardScrollDelta,
} from './readerHelpers';
import { scrollBehavior } from './motion';
import type { SelectionResult } from './useOneSwipe';
import { useVoiceRecorder } from './useVoiceRecorder';
import type { RecordedVoiceResult } from './useVoiceRecorder';

type DockMode = 'menu' | 'comment' | 'voice' | 'scribble';
type Point = [number, number];

interface ActionDockProps {
  selection: SelectionResult;
  groupId?: string;
  authorId?: string;
  onSaved: (saved: Annotation) => void;
  onCancel: () => void;
}

export function ActionDock({
  selection,
  groupId = DEFAULT_GROUP_ID,
  authorId = CURRENT_USER_ID,
  onSaved,
  onCancel,
}: ActionDockProps) {
  const [mode, setMode] = useState<DockMode>('menu');
  const [commentText, setCommentText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [strokes, setStrokes] = useState<Point[][]>([]);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const activeStrokeRef = useRef<Point[] | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!selection.viaKeyboard) return;
    const origin = document.activeElement;
    dockRef.current?.querySelector('button')?.focus();
    return () => {
      if (origin instanceof HTMLElement && origin.isConnected) {
        origin.focus({ preventScroll: true });
      }
    };
  }, [selection]);

  async function copyQuote() {
    try {
      await navigator.clipboard.writeText(selection.anchor.exact);
      setCopied(true);
    } catch {
      setError('Copying is blocked by this browser');
    }
  }

  // Dismiss floating menu if user scrolls more than 60px away from the selection
  useEffect(() => {
    if (mode !== 'menu') return;
    const initialScrollY = window.scrollY;
    const handleScroll = () => {
      if (Math.abs(window.scrollY - initialScrollY) > 60) {
        onCancel();
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll);
    };
  }, [mode, onCancel]);

  const {
    status: recStatus,
    liveLevel,
    elapsedMs,
    micError,
    startRecording,
    stopRecording,
    cancelRecording,
    simulateVoiceNote,
  } = useVoiceRecorder();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      cancelRecording();
      onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [cancelRecording, onCancel]);

  // Mobile keyboard fix: keep the selected line visible above the virtual keyboard
  useEffect(() => {
    if (mode !== 'comment') return;
    const vv = window.visualViewport;
    if (!vv) return;

    const adjustForKeyboard = () => {
      const dockHeight = dockRef.current?.getBoundingClientRect().height ?? 210;
      const delta = computeKeyboardScrollDelta(
        selection.rect.bottom,
        vv.height,
        vv.offsetTop,
        dockHeight
      );
      if (delta > 0) {
        window.scrollBy({ top: delta, behavior: scrollBehavior() });
      }
    };

    vv.addEventListener('resize', adjustForKeyboard);
    vv.addEventListener('scroll', adjustForKeyboard);
    const timer = window.setTimeout(adjustForKeyboard, 120);

    return () => {
      window.clearTimeout(timer);
      vv.removeEventListener('resize', adjustForKeyboard);
      vv.removeEventListener('scroll', adjustForKeyboard);
    };
  }, [mode, selection.rect.bottom]);

  async function saveHighlight() {
    setSaving(true);
    setError(null);
    try {
      const annotation: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'highlight',
        anchor: selection.anchor,
        created_at: Date.now(),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save highlight');
    } finally {
      setSaving(false);
    }
  }

  async function saveComment() {
    const trimmed = commentText.trim();
    if (!trimmed) return;
    setSaving(true);
    setError(null);
    try {
      const annotation: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'comment',
        anchor: selection.anchor,
        body_text: trimmed,
        created_at: Date.now(),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save comment');
    } finally {
      setSaving(false);
    }
  }

  async function commitVoiceResult(result: RecordedVoiceResult) {
    setSaving(true);
    setError(null);
    try {
      const annotationId = globalThis.crypto.randomUUID();
      const { audio_opfs_path } = await mediaClient.writeAudioBlob(
        annotationId,
        result.buffer
      );
      const annotation: Annotation = {
        id: annotationId,
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'voice',
        anchor: selection.anchor,
        audio_opfs_path,
        waveform_peaks: result.waveformPeaks,
        body_text: JSON.stringify({
          mimeType: result.mimeType,
          durationMs: result.durationMs,
        }),
        created_at: Date.now(),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save voice memo');
    } finally {
      setSaving(false);
    }
  }

  async function handleStopAndSaveVoice() {
    const res = await stopRecording();
    if (res) {
      await commitVoiceResult(res);
    }
  }

  async function handleSimulateVoice() {
    const res = simulateVoiceNote();
    await commitVoiceResult(res);
  }

  function toSvgCoords(e: React.PointerEvent<SVGSVGElement>): Point {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / Math.max(1, rect.width)) * 280);
    const y = Math.round(((e.clientY - rect.top) / Math.max(1, rect.height)) * 120);
    return [Math.max(0, Math.min(280, x)), Math.max(0, Math.min(120, y))];
  }

  function handleScribbleDown(e: React.PointerEvent<SVGSVGElement>) {
    e.preventDefault();
    drawingPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if unsupported
    }
    const pt = toSvgCoords(e);
    activeStrokeRef.current = [pt];
    setStrokes((prev) => [...prev, [pt]]);
  }

  function handleScribbleMove(e: React.PointerEvent<SVGSVGElement>) {
    if (drawingPointerIdRef.current !== e.pointerId || !activeStrokeRef.current) return;
    const pt = toSvgCoords(e);
    activeStrokeRef.current = [...activeStrokeRef.current, pt];
    const updated = activeStrokeRef.current;
    setStrokes((prev) => {
      if (prev.length === 0) return [updated];
      return [...prev.slice(0, -1), updated];
    });
  }

  function handleScribbleUp(e: React.PointerEvent<SVGSVGElement>) {
    if (drawingPointerIdRef.current !== e.pointerId) return;
    drawingPointerIdRef.current = null;
    activeStrokeRef.current = null;
  }

  async function saveScribble() {
    if (strokes.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const annotation: Annotation = {
        id: globalThis.crypto.randomUUID(),
        doc_hash: selection.anchor.source_cts_hash,
        group_id: groupId,
        author_id: authorId,
        type: 'scribble',
        anchor: selection.anchor,
        body_text: JSON.stringify({ strokes }),
        created_at: Date.now(),
      };
      await storageClient.saveAnnotation(annotation);
      onSaved(annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save scribble');
    } finally {
      setSaving(false);
    }
  }

  const vw = typeof window !== 'undefined' ? window.innerWidth : 800;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 700;
  const dockWidth = Math.min(vw - 24, 340);
  const left = Math.max(12, Math.min(vw - dockWidth - 12, selection.rect.left));
  const placeBelow = selection.rect.top < 120;
  const top = placeBelow
    ? Math.min(vh - 72, selection.rect.bottom + 10)
    : Math.max(60, selection.rect.top - 60);

  if (mode === 'menu') {
    return (
      <div
        ref={dockRef}
        data-interactive="true"
        style={{ left: `${left}px`, top: `${top}px`, width: `${dockWidth}px` }}
        className="fixed z-40 rounded-2xl border marge-panel p-1.5 shadow-xl backdrop-blur-md animate-fade-in"
      >
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            disabled={saving}
            onClick={saveHighlight}
            className="min-h-[44px] flex-1 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer"
          >
            Highlight
          </button>
          <button
            type="button"
            onClick={() => setMode('comment')}
            className="min-h-[44px] flex-1 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer"
          >
            Comment
          </button>
          <button
            type="button"
            onClick={() => setMode('voice')}
            className="min-h-[44px] flex-1 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer"
          >
            Voice
          </button>
          <button
            type="button"
            onClick={() => setMode('scribble')}
            className="min-h-[44px] flex-1 rounded-xl px-2 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer"
          >
            Scribble
          </button>
          <button
            type="button"
            onClick={() => void copyQuote()}
            aria-label={copied ? 'Copied quote' : 'Copy quote'}
            className="min-h-[44px] flex-1 rounded-xl px-1 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-95 cursor-pointer"
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close dock"
            className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-xs marge-muted marge-hover transition-transform duration-100 ease-out active:scale-95 cursor-pointer"
          >
            ✕
          </button>
        </div>
        {error && <p className="mt-1 px-2 text-xs text-rose-600">{error}</p>}
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50">
      <div
        onClick={() => {
          cancelRecording();
          onCancel();
        }}
        className="fixed inset-0 z-40 bg-stone-950/25 backdrop-blur-[1px] animate-fade-in"
      />
      <div
        ref={dockRef}
        data-interactive="true"
        style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom, 0px))' }}
        className="fixed inset-x-0 bottom-0 z-50 mx-auto w-full max-w-xl rounded-t-3xl border-t marge-panel px-4 pt-3 shadow-2xl animate-sheet-up"
      >
        <div className="mb-2 flex justify-center" aria-hidden="true">
          <span className="h-1 w-10 marge-track rounded-full" />
        </div>

        {mode === 'comment' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider marge-muted">
                Add margin note
              </span>
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[44px] px-2 text-xs font-medium marge-muted marge-hover active:scale-95 cursor-pointer"
              >
                Cancel
              </button>
            </div>
            <p className="line-clamp-2 border-l-2 border-amber-400 pl-2.5 text-xs italic marge-muted">
              &ldquo;{selection.anchor.exact}&rdquo;
            </p>
            <textarea
              autoFocus
              rows={3}
              enterKeyHint="send"
              value={commentText}
              onChange={(e) => setCommentText(e.target.value)}
              placeholder="Write a thought for your reading circle..."
              className="w-full resize-none rounded-xl border marge-field p-3 text-base"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMode('menu')}
                className="min-h-[44px] rounded-xl px-4 text-sm font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer"
              >
                Back
              </button>
              <button
                type="button"
                disabled={saving || !commentText.trim()}
                onClick={saveComment}
                className="min-h-[44px] rounded-xl marge-primary px-5 text-sm font-medium transition-transform duration-100 ease-out active:scale-[0.97] disabled:opacity-40 cursor-pointer"
              >
                {saving ? 'Saving...' : 'Save Note'}
              </button>
            </div>
          </div>
        )}

        {mode === 'voice' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider marge-muted">
                Offline Voice Memo
              </span>
              <button
                type="button"
                onClick={() => {
                  cancelRecording();
                  onCancel();
                }}
                className="min-h-[44px] px-2 text-xs font-medium marge-muted marge-hover active:scale-95 cursor-pointer"
              >
                Cancel
              </button>
            </div>

            <div className="space-y-2 rounded-2xl border marge-field p-3.5">
              <div className="flex items-center justify-between text-xs marge-muted">
                <span>
                  {recStatus === 'recording'
                    ? 'Recording...'
                    : recStatus === 'processing'
                      ? 'Encoding...'
                      : 'Ready to record'}
                </span>
                <span className="font-mono">{(elapsedMs / 1000).toFixed(1)}s</span>
              </div>
              <div className="h-2.5 w-full marge-track overflow-hidden rounded-full">
                <div
                  style={{ width: `${Math.max(4, Math.round(liveLevel * 100))}%` }}
                  className="h-full rounded-full bg-amber-600 transition-all duration-75"
                />
              </div>
            </div>

            {micError && (
              <p className="rounded-xl marge-field border px-3 py-2 text-xs">
                Mic unavailable ({micError}). You can use a simulated 3s voice note below.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  cancelRecording();
                  setMode('menu');
                }}
                className="min-h-[44px] rounded-xl px-4 text-sm font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer"
              >
                Back
              </button>
              {recStatus === 'recording' ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleStopAndSaveVoice}
                  className="min-h-[44px] flex-1 rounded-xl bg-rose-600 px-4 text-sm font-medium text-white transition-transform duration-100 ease-out hover:bg-rose-700 active:scale-[0.97] cursor-pointer"
                >
                  Stop &amp; Save
                </button>
              ) : (
                <button
                  type="button"
                  disabled={saving || recStatus === 'processing'}
                  onClick={() => void startRecording()}
                  className="min-h-[44px] flex-1 rounded-xl marge-primary px-4 text-sm font-medium transition-transform duration-100 ease-out active:scale-[0.97] disabled:opacity-40 cursor-pointer"
                >
                  Start Mic
                </button>
              )}
              {micError && (
                <button
                  type="button"
                  disabled={saving || recStatus === 'recording'}
                  onClick={() => void handleSimulateVoice()}
                  className="min-h-[44px] rounded-xl border marge-field px-3 text-xs font-medium transition-transform duration-100 ease-out marge-hover active:scale-[0.97] disabled:opacity-40 cursor-pointer"
                >
                  Simulate 3s Voice Note
                </button>
              )}
            </div>
          </div>
        )}

        {mode === 'scribble' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider marge-muted">
                Margin Scribble
              </span>
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[44px] px-2 text-xs font-medium marge-muted marge-hover active:scale-95 cursor-pointer"
              >
                Cancel
              </button>
            </div>
            <svg
              viewBox="0 0 280 120"
              onPointerDown={handleScribbleDown}
              onPointerMove={handleScribbleMove}
              onPointerUp={handleScribbleUp}
              onPointerCancel={handleScribbleUp}
              style={{ touchAction: 'none' }}
              className="h-40 w-full rounded-2xl border marge-field cursor-crosshair"
            >
              {strokes.map((pts, idx) => (
                <polyline
                  key={idx}
                  fill="none"
                  stroke="var(--reader-accent)"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={pts.map(([x, y]) => `${x},${y}`).join(' ')}
                />
              ))}
            </svg>
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMode('menu')}
                className="min-h-[44px] rounded-xl px-4 text-sm font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer"
              >
                Back
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStrokes([])}
                  className="min-h-[44px] rounded-xl px-4 text-sm font-medium marge-muted marge-hover transition-transform duration-100 ease-out active:scale-[0.97] cursor-pointer"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={saving || strokes.length === 0}
                  onClick={saveScribble}
                  className="min-h-[44px] rounded-xl marge-primary px-5 text-sm font-medium transition-transform duration-100 ease-out active:scale-[0.97] disabled:opacity-40 cursor-pointer"
                >
                  {saving ? 'Saving...' : 'Save Scribble'}
                </button>
              </div>
            </div>
          </div>
        )}

        {error && <p className="mt-2 text-xs text-rose-600">{error}</p>}
      </div>
    </div>
  );
}
