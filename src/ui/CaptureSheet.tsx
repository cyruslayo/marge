/**
 * Capture Anywhere sheet: say a quote, type/paste one, or land here from
 * the OS share sheet — review it, optionally find it in a book on the
 * shelf, then save it placed in that book or as an Unsorted capture.
 *
 * Voice is transcribed on-device with the local Whisper client; the
 * server transcribe path is only a labelled fallback when the local
 * attempt fails. A failed transcription keeps both the typed text and
 * the recording, so retrying never means re-speaking. The in-progress
 * draft (text + chosen target) is persisted to localStorage keyed by
 * captureId and cleared only on save or explicit discard.
 *
 * Photo OCR is not available yet and deliberately has no control here.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Check, Mic, Search, Square, Type, Undo2 } from 'lucide-react';
import {
  MAX_NOTE_CHARS,
  MAX_QUOTE_CHARS,
  createCaptureDraft,
  createShareCaptureDraft,
  reduceCapture,
  resolveSaveTarget,
  type CaptureDraftState,
  type CaptureEvent,
} from '../core/capture';
import type { CanonicalDocument } from '../core/types';
import type {
  StoredDocumentWithProgress,
  StoredReadingRecord,
} from '../workers/rpcTypes';
import { getClientUserId, transcribeAudio } from '../workers/syncClient';
import { mediaClient, storageClient } from '../workers/workerClient';
import { transcribeWithLocalWhisper } from '../workers/whisperClient';
import { BottomSheet } from './BottomSheet';
import { useVoiceRecorder } from './useVoiceRecorder';
import {
  UNSORTED_RECORD_ID,
  UNSORTED_RECORD_TITLE,
  captureMatchFromCandidates,
  documentCaptureRecordId,
  findCaptureCandidates,
  isDocumentCaptureRecordId,
  isUnsortedRecord,
  syntheticRecordForDocument,
  prepareCaptureCommit,
  captureImportBatchId,
  type CaptureCandidate,
  type CaptureUiMode,
} from './captureFlow';

export type CaptureSheetMode = 'voice' | 'text' | 'share';

export interface CaptureSavedInfo {
  captureId: string;
  batchId: string;
  recordId: string;
  recordTitle: string;
  alignmentStatus: 'placed' | 'needs_review' | 'quote_only';
}

interface CaptureSheetProps {
  open: boolean;
  onClose: () => void;
  documents?: readonly StoredDocumentWithProgress[];
  records?: readonly StoredReadingRecord[];
  initialMode?: CaptureSheetMode;
  initialQuote?: string;
  initialNote?: string;
  sourceUrl?: string | null;
  sourceTitle?: string | null;
  /** Explicit preselected target record (or the Unsorted id). */
  defaultRecordId?: string | null;
  captureId?: string;
  authorId?: string;
  onSaved?: (info: CaptureSavedInfo) => void;
  /** Injectable for tests; defaults are the app's real transcribers. */
  transcribeLocal?: (buffer: ArrayBuffer, onProgress?: (pct: number) => void) => Promise<string>;
  transcribeServer?: (buffer: ArrayBuffer, mimeType: string) => Promise<string | null>;
  loadCanonicalDoc?: (
    doc: StoredDocumentWithProgress
  ) => Promise<CanonicalDocument | null | undefined>;
}

const DRAFT_PREFIX = 'marge:capture-draft:';
const DRAFT_POINTER = 'marge:capture-draft:current';
export const MAX_CAPTURE_AUDIO_MS = 120_000;
export const MAX_CAPTURE_AUDIO_BYTES = 25 * 1024 * 1024;

interface PersistedDraft {
  captureId: string;
  mode: CaptureUiMode;
  quoteText: string;
  noteText: string;
  targetRecordId: string | null;
  sourceUrl: string | null;
  sourceTitle: string | null;
  usedVoice: boolean;
}

function newCaptureId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  const uniq =
    typeof cryptoObj?.randomUUID === 'function'
      ? cryptoObj.randomUUID()
      : Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  return 'capture-' + uniq;
}

function loadPersistedDraft(): PersistedDraft | null {
  try {
    const id = window.localStorage.getItem(DRAFT_POINTER);
    if (!id) return null;
    const raw = window.localStorage.getItem(DRAFT_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedDraft;
    if (
      !parsed ||
      typeof parsed.captureId !== 'string' ||
      typeof parsed.quoteText !== 'string' ||
      typeof parsed.noteText !== 'string'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function persistDraft(draft: PersistedDraft): void {
  try {
    window.localStorage.setItem(DRAFT_PREFIX + draft.captureId, JSON.stringify(draft));
    window.localStorage.setItem(DRAFT_POINTER, draft.captureId);
  } catch {
    // Storage full/blocked: the in-memory draft still works for this session.
  }
}

function clearPersistedDraft(captureId: string): void {
  try {
    window.localStorage.removeItem(DRAFT_PREFIX + captureId);
    if (window.localStorage.getItem(DRAFT_POINTER) === captureId) {
      window.localStorage.removeItem(DRAFT_POINTER);
    }
  } catch {
    // Ignore: nothing else to clean up.
  }
}

function derivedShareNote(sourceTitle?: string | null, sourceUrl?: string | null): string {
  const parts = [sourceTitle?.trim(), sourceUrl?.trim()].filter(Boolean);
  return parts.join('\n\n');
}

function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins + ':' + String(secs).padStart(2, '0');
}

export function CaptureSheet({
  open,
  onClose,
  documents = [],
  records: recordsProp,
  initialMode,
  initialQuote,
  initialNote,
  sourceUrl,
  sourceTitle,
  defaultRecordId,
  captureId: captureIdProp,
  authorId,
  onSaved,
  transcribeLocal,
  transcribeServer,
  loadCanonicalDoc,
}: CaptureSheetProps) {
  const recorder = useVoiceRecorder();
  const [records, setRecords] = useState<readonly StoredReadingRecord[]>(recordsProp ?? []);
  const [tab, setTab] = useState<'say' | 'type'>(
    initialMode === 'text' || initialMode === 'share' ? 'type' : 'say'
  );
  const [isShare] = useState(
    () => initialMode === 'share' || Boolean(sourceUrl || sourceTitle)
  );
  const [sourceUrlState] = useState<string | null>(() => sourceUrl ?? null);
  const [sourceTitleState] = useState<string | null>(() => sourceTitle ?? null);
  const [usedVoice, setUsedVoice] = useState(false);
  const usedVoiceRef = useRef(false);
  const [voicePhase, setVoicePhase] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [whisperProgress, setWhisperProgress] = useState<number | null>(null);
  const [audioBuffer, setAudioBuffer] = useState<ArrayBuffer | null>(null);
  const [audioMime, setAudioMime] = useState('audio/webm');
  const audioRef = useRef<ArrayBuffer | null>(null);
  const [matching, setMatching] = useState(false);
  const matchRequestTokenRef = useRef(0);
  const [candidates, setCandidates] = useState<CaptureCandidate[] | null>(null);
  const [matchChecked, setMatchChecked] = useState(false);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedInfo, setSavedInfo] = useState<CaptureSavedInfo | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undone, setUndone] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const autoStoppedRef = useRef(false);

  // ---- Draft lifecycle -------------------------------------------------
  // The core reducer needs a "start" to leave idle; voice sessions begin
  // manually (below) so a typed draft can also be recorded over without
  // losing the reader's edits. Text/share drafts start here.
  const [draft, setDraft] = useState<CaptureDraftState>(() => {
    const restored = !initialQuote && initialMode !== 'share' && !captureIdProp ? loadPersistedDraft() : null;
    const captureId = captureIdProp ?? restored?.captureId ?? newCaptureId();
    const targetRecordId = restored ? restored.targetRecordId : (defaultRecordId ?? null);
    const targetBookId =
      targetRecordId && targetRecordId !== UNSORTED_RECORD_ID ? targetRecordId : null;
    const shareNote = derivedShareNote(sourceTitle, sourceUrl);
    const quoteText = restored?.quoteText ?? initialQuote ?? '';
    const noteText = restored?.noteText ?? initialNote ?? shareNote;
    const mode: CaptureUiMode = isShare
      ? 'share'
      : restored?.mode ?? (initialMode === 'voice' ? 'voice' : 'text');
    const coreMode = mode === 'voice' ? 'voice' : 'share';
    let state: CaptureDraftState;
    if (mode === 'share' && initialQuote !== undefined && !restored) {
      state = createShareCaptureDraft({ captureId, text: initialQuote, defaultBookId: targetBookId });
      if (noteText) {
        state = { ...state, noteText, userEditedNote: true };
      }
      state = reduceCapture(state, { type: 'start', mode: 'share' });
    } else {
      state = createCaptureDraft({
        captureId,
        mode: coreMode,
        defaultBookId: targetBookId,
        initialQuoteText: quoteText,
        initialNoteText: noteText,
      });
      if (coreMode !== 'voice') {
        state = reduceCapture(state, { type: 'start', mode: 'share' });
      }
    }
    if (restored?.usedVoice) {
      usedVoiceRef.current = true;
    }
    // Lock the preselected target explicitly: a later match result must
    // never silently switch the book the reader chose (or Unsorted).
    state = reduceCapture(state, {
      type: 'target_selected',
      target: targetBookId ? { kind: 'book', bookId: targetBookId } : { kind: 'unsorted' },
    });
    return state;
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const [restoredUsedVoice] = useState(() => usedVoiceRef.current);
  useEffect(() => {
    if (restoredUsedVoice) setUsedVoice(true);
  }, [restoredUsedVoice]);

  const dispatch = useCallback((event: CaptureEvent): CaptureDraftState => {
    const next = reduceCapture(draftRef.current, event);
    draftRef.current = next;
    setDraft(next);
    return next;
  }, []);

  const selectedRecordId = useMemo(() => {
    const target = resolveSaveTarget(draft) ?? draft.target;
    return target.kind === 'book' ? target.bookId : UNSORTED_RECORD_ID;
  }, [draft]);

  const selectedRecord = useMemo(() => {
    const real = records.find((r) => r.id === selectedRecordId);
    if (real) return real;
    if (isDocumentCaptureRecordId(selectedRecordId)) {
      const doc = documents.find(
        (d) => documentCaptureRecordId(d.cts_hash) === selectedRecordId
      );
      if (doc) return syntheticRecordForDocument(doc);
    }
    return null;
  }, [documents, records, selectedRecordId]);

  const finalizedMode = useCallback((): CaptureUiMode => {
    if (isShare) return 'share';
    return usedVoiceRef.current ? 'voice' : 'text';
  }, [isShare]);

  // Persist typed progress (never after save/discard) so a reload or a
  // closed sheet does not lose what was typed.
  useEffect(() => {
    if (draft.status === 'saved' || draft.status === 'discarded') return;
    persistDraft({
      captureId: draft.captureId,
      mode: finalizedMode(),
      quoteText: draft.quoteText,
      noteText: draft.noteText,
      targetRecordId: selectedRecordId === UNSORTED_RECORD_ID ? null : selectedRecordId,
      sourceUrl: sourceUrlState,
      sourceTitle: sourceTitleState,
      usedVoice: usedVoiceRef.current,
    });
  }, [draft, finalizedMode, selectedRecordId, sourceUrlState, sourceTitleState]);

  // Keep handed-in records current (the shelf loads them asynchronously).
  useEffect(() => {
    if (recordsProp) setRecords(recordsProp);
  }, [recordsProp]);

  // Load the reader's records once when no list was handed in.
  useEffect(() => {
    if (!open || recordsProp) return;
    let cancelled = false;
    if (typeof storageClient.listReadingRecords === 'function') {
      void storageClient
        .listReadingRecords({})
        .then((rows) => {
          if (!cancelled && Array.isArray(rows)) setRecords(rows);
        })
        .catch(() => {
          if (!cancelled) setRecords([]);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, recordsProp]);

  // ---- Voice -----------------------------------------------------------
  const defaultLoadCanonicalDoc = useCallback(
    async (doc: StoredDocumentWithProgress) => mediaClient.readCanonicalDocument(doc.opfs_cts_path),
    []
  );
  const loader = loadCanonicalDoc ?? defaultLoadCanonicalDoc;

  const runTranscription = useCallback(
    async (buffer: ArrayBuffer, mimeType: string) => {
      setVoiceError(null);
      setVoiceNotice(null);
      setWhisperProgress(0);
      setVoicePhase('transcribing');
      const local = transcribeLocal ?? ((buf: ArrayBuffer, onProgress?: (pct: number) => void) => transcribeWithLocalWhisper(buf, onProgress));
      const server =
        transcribeServer ??
        (async (buf: ArrayBuffer, mime: string) => {
          const result = await transcribeAudio(buf, mime);
          return result.transcript;
        });
      let text: string | null = null;
      let provider: 'on-device' | 'server' | null = null;
      try {
        text = await local(buffer, (pct) => setWhisperProgress(pct));
        if (!text?.trim()) throw new Error('On-device transcription returned no text');
        provider = 'on-device';
      } catch {
        setVoiceNotice('On-device transcription did not work, so Marge is trying the server transcriber for this recording.');
        try {
          text = await server(buffer, mimeType);
          provider = text?.trim() ? 'server' : null;
        } catch {
          text = null;
        }
      }
      setWhisperProgress(null);
      setVoicePhase('idle');
      if (text !== null && text.trim()) {
        dispatch({ type: 'transcription_succeeded', text, provider: provider ?? undefined });
        setVoiceNotice(
          provider === 'server'
            ? 'Transcribed by the server (on-device transcription was unavailable).'
            : 'Transcribed on this device.'
        );
        setAudioBuffer(null);
        audioRef.current = null;
      } else {
        dispatch({
          type: 'transcription_failed',
          message: 'Transcription failed. Your recording and anything you typed are kept — try again.',
        });
        setVoiceError(
          'Transcription failed. Your recording is kept here — tap Retry transcription, or type the quote yourself.'
        );
      }
    },
    [dispatch, transcribeLocal, transcribeServer]
  );

  const beginTranscriptionSession = useCallback((): CaptureDraftState => {
    // Reuse the reducer's own session start where its lifecycle allows;
    // a re-record from the editor starts an equivalent session manually
    // (same pending-request shape) so typed text is never clobbered.
    let next = draftRef.current;
    if (next.status === 'idle') {
      next = reduceCapture(next, { type: 'start', mode: 'voice' });
      next = reduceCapture(next, { type: 'media_captured' });
      next = reduceCapture(next, { type: 'media_captured' });
      if (next.status !== 'transcribing') {
        // fall through to the manual begin below
        next = draftRef.current;
      } else {
        draftRef.current = next;
        setDraft(next);
        return next;
      }
    }
    if (next.status === 'failed' && next.failureStage === 'transcription') {
      const retried = reduceCapture(next, { type: 'retry' });
      draftRef.current = retried;
      setDraft(retried);
      return retried;
    }
    const attempts = next.transcriptionAttempts + 1;
    const manual: CaptureDraftState = {
      ...next,
      status: 'transcribing',
      pendingRequest: { kind: 'transcription', requestId: next.captureId + ':transcription:' + attempts },
      transcriptionAttempts: attempts,
      error: null,
      failureStage: null,
      // Keep next.userEditedQuote: the flag is monotonic for the life of a
      // draft, so retrying/re-recording never lets a transcript overwrite
      // text the reader typed (while a fresh draft still fills normally).
    };
    draftRef.current = manual;
    setDraft(manual);
    return manual;
  }, []);

  const handleStartRecording = useCallback(async () => {
    setVoiceError(null);
    setVoiceNotice(null);
    autoStoppedRef.current = false;
    const started = await recorder.startRecording();
    if (!started) {
      setVoiceError(recorder.micError ?? 'Microphone access was denied. You can type the quote instead.');
      return;
    }
    usedVoiceRef.current = true;
    setUsedVoice(true);
    setVoicePhase('recording');
    // Give the reducer a recording session when starting from idle.
    if (draftRef.current.status === 'idle') {
      dispatch({ type: 'start', mode: 'voice' });
    }
  }, [dispatch, recorder]);

  const handleStopRecording = useCallback(async () => {
    const result = await recorder.stopRecording();
    setVoicePhase('idle');
    if (!result) {
      setVoiceError(recorder.micError ?? 'No recording was captured. Try again, or type the quote.');
      return;
    }
    if (result.durationMs > MAX_CAPTURE_AUDIO_MS) {
      setVoiceError('That recording is longer than 2 minutes, so it was not transcribed. Record a shorter quote, or type it.');
      return;
    }
    if (result.buffer.byteLength > MAX_CAPTURE_AUDIO_BYTES) {
      setVoiceError('That recording is too large to transcribe here. Record a shorter quote, or type it.');
      return;
    }
    usedVoiceRef.current = true;
    setUsedVoice(true);
    audioRef.current = result.buffer;
    setAudioBuffer(result.buffer);
    setAudioMime(result.mimeType || 'audio/webm');
    beginTranscriptionSession();
    void runTranscription(result.buffer, result.mimeType || 'audio/webm');
  }, [beginTranscriptionSession, recorder, runTranscription]);

  // Hard duration guard: stop at the limit instead of recording forever.
  useEffect(() => {
    if (voicePhase !== 'recording' || recorder.elapsedMs < MAX_CAPTURE_AUDIO_MS || autoStoppedRef.current) return;
    autoStoppedRef.current = true;
    void handleStopRecording();
  }, [voicePhase, recorder.elapsedMs, handleStopRecording]);

  const handleRetryTranscription = useCallback(() => {
    const buffer = audioRef.current ?? audioBuffer;
    if (!buffer) {
      setVoiceError('The recording is no longer available. Record again, or type the quote.');
      return;
    }
    beginTranscriptionSession();
    void runTranscription(buffer, audioMime);
  }, [audioBuffer, audioMime, beginTranscriptionSession, runTranscription]);

  const handleCancelRecording = useCallback(() => {
    recorder.cancelRecording();
    setVoicePhase('idle');
  }, [recorder]);

  // ---- Editing ---------------------------------------------------------
  const handleQuoteChange = (text: string) => {
    // Invalidate any in-flight match for the old quote right away; its
    // late result must not populate candidates for the edited text.
    matchRequestTokenRef.current += 1;
    setMatching(false);
    setCandidates(null);
    setMatchChecked(false);
    setMatchError(null);
    dispatch({ type: 'quote_edited', text });
  };

  const handleNoteChange = (text: string) => {
    dispatch({ type: 'note_edited', text });
  };

  const handleTargetChange = (recordId: string) => {
    dispatch({
      type: 'target_selected',
      target:
        recordId === UNSORTED_RECORD_ID
          ? { kind: 'unsorted' }
          : { kind: 'book', bookId: recordId },
    });
  };

  // ---- Matching --------------------------------------------------------
  const handleFindInBooks = useCallback(async () => {
    const quote = draftRef.current.quoteText;
    if (!quote.trim()) {
      setMatchError('Add a quote before searching your books.');
      return;
    }
    const requestToken = matchRequestTokenRef.current + 1;
    matchRequestTokenRef.current = requestToken;
    setMatchError(null);
    setMatching(true);
    // A failed save/match can be left behind; get back to an editable
    // state first so match_requested applies.
    let current = draftRef.current;
    if (current.status === 'failed') {
      const retried = dispatch({ type: 'retry' });
      if (retried.status === 'editing' || retried.status === 'ready_to_save') {
        current = retried;
      }
    }
    if (current.status === 'idle' || current.status === 'drafting') {
      dispatch({ type: 'media_captured' });
      current = draftRef.current;
    }
    const requested = dispatch({ type: 'match_requested' });
    const requestId = requested.pendingRequest?.requestId;
    try {
      const found = await findCaptureCandidates({
        quote,
        records,
        documents,
        loadCanonicalDoc: loader,
      });
      if (matchRequestTokenRef.current !== requestToken || draftRef.current.quoteText !== quote) {
        return;
      }
      setCandidates(found);
      setMatchChecked(true);
      dispatch({
        type: 'match_resolved',
        result: captureMatchFromCandidates(found),
        requestId,
      });
    } catch {
      if (matchRequestTokenRef.current !== requestToken || draftRef.current.quoteText !== quote) {
        return;
      }
      dispatch({ type: 'match_failed', message: 'Matching did not finish. Your quote is unchanged — try again.', requestId });
      setMatchError('Matching did not finish. Your quote is unchanged — try again.');
      setMatchChecked(true);
    } finally {
      // Only the current request may clear the spinner; a stale completion
      // must not clear matching for a newer request.
      if (matchRequestTokenRef.current === requestToken) {
        setMatching(false);
      }
    }
  }, [dispatch, documents, loader, records]);

  // ---- Save / undo / discard ------------------------------------------
  const handleSave = useCallback(async () => {
    if (savingRef.current) return;
    const current = draftRef.current;
    if (current.status === 'saved') return;
    if (!current.quoteText.trim() && !current.noteText.trim()) {
      setSaveError('Add a quote first — or write a note — before saving.');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      // Recover editable/savable status through the reducer (a previous
      // save failure retries with the same captureId).
      let working = current;
      if (working.status === 'failed' && working.failureStage === 'save') {
        working = dispatch({ type: 'retry' });
      }
      if (working.status === 'idle' || working.status === 'drafting') {
        working = dispatch({ type: 'media_captured' });
      }
      const target = resolveSaveTarget(working);
      if (!target) {
        setSaveError('This quote fits more than one book. Choose a book — or Unsorted captures — to save it.');
        savingRef.current = false;
        setSaving(false);
        return;
      }
      const requested = dispatch({ type: 'save_requested' });
      if (requested.status !== 'saving') {
        setSaveError('This capture is not ready to save yet. Add a quote or a note first.');
        savingRef.current = false;
        setSaving(false);
        return;
      }
      const recordId = target.kind === 'book' ? target.bookId : UNSORTED_RECORD_ID;
      const existingRecord = records.find((r) => r.id === recordId) ?? null;
      const createTargetRecord =
        !existingRecord && isDocumentCaptureRecordId(recordId);
      const targetRecord =
        existingRecord ??
        (createTargetRecord
          ? (() => {
              const doc = documents.find(
                (d) => documentCaptureRecordId(d.cts_hash) === recordId
              );
              return doc ? syntheticRecordForDocument(doc) : null;
            })()
          : null);

      let canonicalDoc: CanonicalDocument | null = null;
      if (targetRecord?.linked_doc_hash && targetRecord.linked_document_available) {
        const docMeta = documents.find((d) => d.cts_hash === targetRecord.linked_doc_hash);
        if (docMeta) {
          try {
            canonicalDoc = (await loader(docMeta)) ?? null;
          } catch {
            canonicalDoc = null;
          }
        }
      }

      let existingHighlights: Awaited<ReturnType<typeof storageClient.listImportedHighlights>> | undefined;
      try {
        if (
          typeof storageClient.listImportedHighlights === 'function' &&
          !isUnsortedRecord(targetRecord) &&
          !createTargetRecord
        ) {
          existingHighlights = await storageClient.listImportedHighlights(recordId);
        }
      } catch {
        existingHighlights = undefined;
      }

      // Stable per captureId so retries after an ambiguous failure commit
      // under the same batch id and Undo targets the batch that landed.
      const batchId = captureImportBatchId(working.captureId);
      const prepared = prepareCaptureCommit({
        capture: {
          captureId: working.captureId,
          mode: finalizedMode(),
          quote: working.quoteText,
          note: working.noteText,
          targetRecordId: recordId,
          sourceUrl: sourceUrlState,
          sourceTitle: sourceTitleState,
          provider: working.provider ?? (finalizedMode() === 'voice' ? 'whisper' : null),
        },
        targetRecord,
        canonicalDoc,
        createTargetRecord,
        existingHighlights,
        authorId: authorId ?? getClientUserId(),
        batchId,
      });
      await storageClient.commitReadingImport(prepared.input);
      dispatch({
        type: 'save_succeeded',
        savedAt: Date.now(),
        requestId: requested.pendingRequest?.requestId,
      });
      clearPersistedDraft(working.captureId);
      const info: CaptureSavedInfo = {
        captureId: working.captureId,
        batchId,
        recordId,
        recordTitle:
          recordId === UNSORTED_RECORD_ID ? UNSORTED_RECORD_TITLE : (targetRecord?.title ?? 'your book'),
        alignmentStatus: prepared.alignmentStatus,
      };
      setSavedInfo(info);
      setUndone(false);
      setUndoError(null);
      onSaved?.(info);
    } catch (err) {
      dispatch({
        type: 'save_failed',
        message: err instanceof Error ? err.message : 'Could not save this capture.',
      });
      setSaveError(
        (err instanceof Error ? err.message : 'Could not save this capture.') +
          ' Your draft is kept — try saving again.'
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [authorId, dispatch, documents, finalizedMode, loader, onSaved, records, sourceTitleState, sourceUrlState]);

  const handleUndo = useCallback(async () => {
    if (!savedInfo || undoing || undone) return;
    setUndoing(true);
    setUndoError(null);
    try {
      await storageClient.undoReadingImport(savedInfo.batchId);
      setUndone(true);
      onSaved?.(savedInfo);
    } catch (err) {
      setUndoError(
        (err instanceof Error ? err.message : 'Undo did not finish.') +
          ' The capture is still saved.'
      );
    } finally {
      setUndoing(false);
    }
  }, [onSaved, savedInfo, undoing, undone]);

  const handleDiscard = useCallback(() => {
    // The reducer ignores discard while a save is in flight; never clear
    // the persisted draft or close over an in-flight commit.
    if (savingRef.current || draftRef.current.status === 'saving') return;
    const next = dispatch({ type: 'discard' });
    if (next.status !== 'discarded') return;
    clearPersistedDraft(next.captureId);
    onClose();
  }, [dispatch, onClose]);

  const bookOptions = useMemo(
    () => records.filter((r) => !isUnsortedRecord(r)),
    [records]
  );
  // Shelf books without a reading record yet are targets too: saving
  // creates their record (linked to the document) in the same batch.
  const documentOptions = useMemo(
    () =>
      documents.filter(
        (d) => !records.some((r) => r.linked_doc_hash === d.cts_hash)
      ),
    [documents, records]
  );
  const actionableCandidates = useMemo(
    () => (candidates ?? []).filter((c) => c.status === 'placed' || c.status === 'needs_review'),
    [candidates]
  );
  const hasText = Boolean(draft.quoteText.trim() || draft.noteText.trim());
  const recordTitleFor = (id: string) =>
    id === UNSORTED_RECORD_ID
      ? UNSORTED_RECORD_TITLE
      : (records.find((r) => r.id === id)?.title ??
        documents.find((d) => documentCaptureRecordId(d.cts_hash) === id)?.title ??
        'Selected book');

  return (
    <BottomSheet open={open} onClose={onClose} title="Capture" subtitle="Say it, type it, or share it into Marge">
      <div className="space-y-4 pb-2">
        {savedInfo ? (
          <div className="space-y-3" role="status">
            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-950">
              <p className="flex items-center gap-2 font-medium">
                <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                Saved to {savedInfo.recordTitle}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-emerald-900">
                {undone
                  ? 'Undone — this capture was removed again.'
                  : savedInfo.alignmentStatus === 'placed'
                    ? 'Placed on the page in that book. Find it in the book notebook or All notes.'
                    : savedInfo.recordId === UNSORTED_RECORD_ID
                      ? 'Kept in Unsorted captures. Find it in All notes.'
                      : 'Saved with that book’s notes, not placed on a page. Find it in All notes.'}
              </p>
            </div>
            {undoError && (
              <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                {undoError}
              </p>
            )}
            {!undone ? (
              <button
                type="button"
                disabled={undoing}
                onClick={() => void handleUndo()}
                className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
              >
                <Undo2 className="h-4 w-4" aria-hidden="true" />
                {undoing ? 'Undoing…' : 'Undo save'}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] w-full rounded-xl bg-stone-900 px-4 text-sm font-semibold text-white hover:bg-stone-800 cursor-pointer"
            >
              Done
            </button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-1.5 rounded-2xl border border-stone-200 bg-white/75 p-1" role="tablist" aria-label="Capture mode">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'say'}
                onClick={() => setTab('say')}
                className={
                  'flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl text-sm font-medium cursor-pointer ' +
                  (tab === 'say' ? 'bg-stone-900 text-white' : 'text-stone-700 hover:bg-stone-100')
                }
              >
                <Mic className="h-4 w-4" aria-hidden="true" />
                Say it
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'type'}
                onClick={() => setTab('type')}
                className={
                  'flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl text-sm font-medium cursor-pointer ' +
                  (tab === 'type' ? 'bg-stone-900 text-white' : 'text-stone-700 hover:bg-stone-100')
                }
              >
                <Type className="h-4 w-4" aria-hidden="true" />
                Type it
              </button>
            </div>

            {isShare && (
              <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900">
                Shared to Marge — the text is your quote and the link/title (if any) is kept with
                it. Nothing is fetched from the link.
              </p>
            )}

            {tab === 'say' ? (
              <section aria-label="Voice capture" className="space-y-3 rounded-2xl border border-stone-200 bg-white p-4">
                <p className="text-sm text-stone-600">
                  Speak the quote. It is transcribed on this device; up to 2 minutes per capture.
                </p>
                {voicePhase === 'recording' ? (
                  <div className="space-y-2">
                    <p className="text-sm font-medium text-stone-900" aria-live="polite">
                      Recording… {formatElapsed(recorder.elapsedMs)}
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleStopRecording()}
                      className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-amber-700 px-4 text-sm font-semibold text-white hover:bg-amber-800 cursor-pointer"
                    >
                      <Square className="h-4 w-4" aria-hidden="true" />
                      Stop recording
                    </button>
                    <button
                      type="button"
                      onClick={handleCancelRecording}
                      className="min-h-[36px] w-full rounded-xl text-sm text-stone-600 hover:bg-stone-100 cursor-pointer"
                    >
                      Cancel recording
                    </button>
                  </div>
                ) : voicePhase === 'transcribing' ? (
                  <p className="text-sm text-stone-700" role="status">
                    Transcribing…
                    {whisperProgress !== null && whisperProgress > 0
                      ? ' ' + Math.round(whisperProgress * 100) + '%'
                      : ''}
                  </p>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleStartRecording()}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-stone-900 px-4 text-sm font-semibold text-white hover:bg-stone-800 cursor-pointer"
                  >
                    <Mic className="h-4 w-4" aria-hidden="true" />
                    {usedVoice || draft.quoteText.trim() ? 'Record again' : 'Record a quote'}
                  </button>
                )}
                {recorder.micError && voicePhase !== 'recording' && (
                  <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                    {recorder.micError} You can type the quote instead.
                  </p>
                )}
                {voiceError && (
                  <div className="space-y-2">
                    <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                      {voiceError}
                    </p>
                    {audioBuffer && (
                      <button
                        type="button"
                        onClick={handleRetryTranscription}
                        className="min-h-[40px] w-full rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 cursor-pointer"
                      >
                        Retry transcription
                      </button>
                    )}
                  </div>
                )}
                {voiceNotice && !voiceError && (
                  <p role="status" className="text-xs text-stone-500">
                    {voiceNotice}
                  </p>
                )}
                <p className="text-xs text-stone-500">Photo OCR isn’t available yet — type or paste the quote instead.</p>
              </section>
            ) : (
              <section aria-label="Typed capture" className="rounded-2xl border border-stone-200 bg-white p-4">
                <p className="text-sm text-stone-600">
                  Type or paste the quote below. Paste works too — the fields underneath are where
                  it lands.
                </p>
              </section>
            )}

            <div className="space-y-3">
              <div>
                <label htmlFor="capture-quote" className="mb-1 block text-sm font-medium text-stone-800">
                  Quote
                </label>
                <textarea
                  id="capture-quote"
                  value={draft.quoteText}
                  maxLength={MAX_QUOTE_CHARS}
                  rows={3}
                  placeholder="The line you want to keep…"
                  onChange={(e) => handleQuoteChange(e.target.value)}
                  className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2.5 text-sm leading-relaxed text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                />
                <p className="mt-1 text-right text-[11px] tabular-nums text-stone-400">
                  {draft.quoteText.length}/{MAX_QUOTE_CHARS}
                </p>
              </div>
              <div>
                <label htmlFor="capture-note" className="mb-1 block text-sm font-medium text-stone-800">
                  Your note
                </label>
                <textarea
                  id="capture-note"
                  value={draft.noteText}
                  maxLength={MAX_NOTE_CHARS}
                  rows={2}
                  placeholder="Why this line matters (optional if you quoted above)…"
                  onChange={(e) => handleNoteChange(e.target.value)}
                  className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2.5 text-sm leading-relaxed text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                />
                <p className="mt-1 text-right text-[11px] tabular-nums text-stone-400">
                  {draft.noteText.length}/{MAX_NOTE_CHARS}
                </p>
              </div>
              {draft.error?.message && draft.status !== 'saved' && (
                <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                  {draft.error.message}
                </p>
              )}
            </div>

            <section aria-label="Where to save" className="space-y-2.5 rounded-2xl border border-stone-200 bg-white p-4">
              <div>
                <label htmlFor="capture-target" className="mb-1 block text-sm font-medium text-stone-800">
                  Save to
                </label>
                <select
                  id="capture-target"
                  aria-label="Save to"
                  value={selectedRecordId}
                  onChange={(e) => handleTargetChange(e.target.value)}
                  className="min-h-[44px] w-full rounded-xl border border-stone-300 bg-white px-3 text-sm text-stone-900 focus:border-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-700/25"
                >
                  <option value={UNSORTED_RECORD_ID}>{UNSORTED_RECORD_TITLE}</option>
                  {bookOptions.map((record) => (
                    <option key={record.id} value={record.id}>
                      {record.title}
                      {record.linked_doc_hash ? '' : ' (not in Marge yet)'}
                    </option>
                  ))}
                  {documentOptions.map((doc) => (
                    <option key={doc.cts_hash} value={documentCaptureRecordId(doc.cts_hash)}>
                      {doc.title}
                    </option>
                  ))}
                  {selectedRecordId !== UNSORTED_RECORD_ID &&
                    !bookOptions.some((r) => r.id === selectedRecordId) &&
                    !documentOptions.some(
                      (d) => documentCaptureRecordId(d.cts_hash) === selectedRecordId
                    ) && (
                      <option value={selectedRecordId}>{recordTitleFor(selectedRecordId)}</option>
                    )}
                </select>
                <p className="mt-1 text-xs text-stone-500">
                  {selectedRecordId === UNSORTED_RECORD_ID
                    ? 'Kept on its own, readable in All notes — not a book on your shelf.'
                    : selectedRecord?.linked_doc_hash
                      ? 'Quotes that match this book are placed on the page.'
                      : 'Saved with this book’s notes; nothing is placed on a page yet.'}
                </p>
              </div>

              <button
                type="button"
                disabled={matching || !draft.quoteText.trim()}
                onClick={() => void handleFindInBooks()}
                className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-stone-300 bg-white px-4 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50 cursor-pointer"
              >
                <Search className="h-4 w-4" aria-hidden="true" />
                {matching ? 'Searching your books…' : 'Find in my books'}
              </button>

              {matchError && (
                <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                  {matchError}
                </p>
              )}

              {matchChecked && candidates && actionableCandidates.length === 0 && (
                <p role="status" className="text-xs leading-relaxed text-stone-600">
                  No match found in your books yet. You can still save to your chosen book above,
                  or to Unsorted captures.
                </p>
              )}

              {actionableCandidates.length > 0 && (
                <div className="space-y-2" aria-label="Books that match this quote">
                  <p className="text-xs font-medium text-stone-600">
                    {actionableCandidates.length === 1
                      ? 'Found in one of your books — choose where it belongs:'
                      : 'This quote fits more than one book. Marge won’t choose for you — pick one:'}
                  </p>
                  {actionableCandidates.map((candidate) => (
                    <div
                      key={candidate.recordId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-stone-900">{candidate.recordTitle}</p>
                        <p className="text-xs text-amber-900">
                          {candidate.label}
                          {candidate.confidence > 0 ? ' · ' + Math.round(candidate.confidence * 100) + '% match' : ''}
                          {selectedRecordId === candidate.recordId ? ' · chosen' : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleTargetChange(candidate.recordId)}
                        className="flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg bg-stone-900 px-3 text-xs font-semibold text-white hover:bg-stone-800 cursor-pointer"
                      >
                        <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        Save to this book
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {saveError && (
              <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-800">
                {saveError}
              </p>
            )}

            <button
              type="button"
              disabled={saving || matching || voicePhase !== 'idle' || !hasText}
              onClick={() => void handleSave()}
              className="min-h-[48px] w-full rounded-xl bg-stone-900 px-4 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Saving…' : 'Save capture'}
            </button>
            {!hasText && (
              <p className="text-center text-xs text-stone-500">
                Add a quote, or write a note, to save this capture.
              </p>
            )}
            {hasText && (
              <button
                type="button"
                disabled={saving || draft.status === 'saving'}
                onClick={handleDiscard}
                className="min-h-[36px] w-full rounded-xl text-sm text-stone-500 hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
              >
                Discard draft
              </button>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}