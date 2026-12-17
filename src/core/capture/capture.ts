/**
 * Pure domain state machine for "Capture Anywhere": capture a quote by
 * voice, by photo/OCR, or from the share inbox, then match it against the
 * library and save it as a highlight/note in a book, or as an Unsorted
 * quote when no book fits.
 *
 * This module is deliberately free of DOM, network, microphone, camera,
 * Whisper, and OCR calls. Providers live outside it: they produce plain
 * events (a transcript string, a match result, a save acknowledgement)
 * and this reducer decides what those events may do to the draft. The
 * same code runs in the browser worker and in Node tests.
 *
 * Lifecycle (main path):
 *
 *   idle --start--> recording | uploading | drafting
 *   recording --media_captured--> uploading
 *   uploading --media_captured--> transcribing (voice) | ocr (photo)
 *   transcribing | ocr --transcription_succeeded / ocr_succeeded--> editing
 *   editing --match_requested--> matching --match_resolved--> ready_to_save
 *   ready_to_save --save_requested--> saving --save_succeeded--> saved
 *
 * Failures (transcription/OCR, matching, save) land in `failed` with a
 * staged `error`; the draft text is preserved and `retry` resumes from
 * the failed stage. `discard` is explicit and terminal for an unsaved
 * draft — except while `saving`, where it is ignored until the save
 * resolves (succeeded: saved; failed: discardable). A saved capture
 * stays saved: later edits, failures, duplicate
 * save taps, and even `discard` cannot change or resurrect it.
 *
 * Save semantics that the UI and the sync/storage layer can rely on:
 * - Every capture has a stable `captureId`, also used as its idempotency
 *   key. `savedItem.id === captureId`, always.
 * - `save_requested` freezes a pending-save snapshot (text + resolved
 *   target). A duplicate tap while saving/saved is a no-op, and a retry
 *   after an ambiguous network failure re-uses the same identity, so a
 *   capture can produce at most one saved item.
 * - If matching is ambiguous (more than one candidate book), saving is
 *   blocked until the user explicitly selects a target or Unsorted.
 *   The matcher — and the default book — never silently picks one.
 *   `resolveSaveTarget` is the single place that decision is made.
 * - The default target only changes on an explicit `target_selected`
 *   event. `match_resolved` records candidates; it never rewrites the
 *   user's target.
 * - Text the user has typed (quote or note edits) is stored verbatim and
 *   is never overwritten by a late transcription result — including a
 *   retried transcription after a failure (the user-edited flag is never
 *   reset within one draft). A transcription that arrives after the user
 *   edited the quote fills nothing but still advances the draft to
 *   `editing` and records its provider.
 * - Events that do not apply to the current status (including late
 *   results after `discard`, and stale results whose `requestId` does
 *   not match the pending request) are ignored: the reducer returns the
 *   input state unchanged. Applied events return a new state object;
 *   the input is never mutated.
 * - Oversized edits/transcripts are rejected atomically: the previous
 *   text and status stay intact (transcription oversize goes to
 *   `failed` so it can be retried; an oversized keystroke-level edit
 *   stays in place with an error the editor can surface). Editing the
 *   quote after a match invalidates that match (status back to
 *   `editing`); editing the note does not.
 */

import { repairCapturedText } from './textCleanup';

export type CaptureMode = 'voice' | 'photo' | 'share';

export type CaptureStatus =
  | 'idle'
  | 'drafting'
  | 'recording'
  | 'uploading'
  | 'transcribing'
  | 'ocr'
  | 'editing'
  | 'matching'
  | 'ready_to_save'
  | 'saving'
  | 'saved'
  | 'failed'
  | 'discarded';

export type CaptureFailureStage = 'transcription' | 'ocr' | 'matching' | 'save';

export interface CaptureError {
  stage: CaptureFailureStage | 'editing';
  /** Stable machine-readable code, e.g. 'transcription_failed', 'too_large'. */
  code: string;
  message: string;
}

/** Where a saved capture belongs. Books are identified by caller-owned ids. */
export type CaptureTarget =
  | { kind: 'unsorted' }
  | { kind: 'book'; bookId: string };

/** One possible home for a capture, as reported by the (injected) matcher. */
export interface MatchCandidate {
  bookId: string;
  label?: string;
  /** Matcher confidence in [0, 1] if the provider supplies one. */
  score?: number;
}

/** The matcher's verdict, injected into the reducer via `match_resolved`. */
export type CaptureMatch =
  | { kind: 'placed'; candidate: MatchCandidate }
  | { kind: 'ambiguous'; candidates: readonly MatchCandidate[] }
  | { kind: 'no_match' };

export type SavedCaptureKind =
  | 'highlight'
  | 'book-note'
  | 'unsorted-quote'
  | 'unsorted-note';

/** Immutable snapshot taken at `save_succeeded` — the one saved item. */
export interface SavedCapture {
  /** Stable identity: always the capture id (the idempotency key). */
  id: string;
  captureId: string;
  idempotencyKey: string;
  mode: CaptureMode;
  kind: SavedCaptureKind;
  quoteText: string;
  noteText: string;
  target: CaptureTarget;
  provider?: string;
  match: CaptureMatch | null;
  /** Caller-supplied save time (epoch ms); null when not supplied. */
  savedAt: number | null;
}

/** Snapshot frozen by `save_requested`; consumed by `save_succeeded`. */
export interface PendingSaveSnapshot {
  quoteText: string;
  noteText: string;
  target: CaptureTarget;
  match: CaptureMatch | null;
}

export interface PendingRequest {
  kind: 'transcription' | 'match' | 'save';
  requestId: string;
}

export interface CaptureDraftState {
  captureId: string;
  /** Same value as captureId; named for the storage layer's upserts. */
  idempotencyKey: string;
  mode: CaptureMode;
  status: CaptureStatus;
  quoteText: string;
  noteText: string;
  /** Desired target: the default book, or the user's explicit choice. */
  target: CaptureTarget;
  /** True only after an explicit `target_selected` event. */
  targetExplicit: boolean;
  /** Preselected book at creation time; null when there is none. */
  defaultBookId: string | null;
  match: CaptureMatch | null;
  candidates: readonly MatchCandidate[];
  provider?: string;
  error: CaptureError | null;
  failureStage: CaptureFailureStage | null;
  pendingRequest: PendingRequest | null;
  pendingSave: PendingSaveSnapshot | null;
  savedItem: SavedCapture | null;
  /** Set once the user edits the quote; late transcripts must not clobber it. */
  userEditedQuote: boolean;
  userEditedNote: boolean;
  transcriptionAttempts: number;
  matchAttempts: number;
  saveAttempts: number;
}

export type CaptureEvent =
  | {
      type: 'start';
      mode?: CaptureMode;
      initialQuoteText?: string;
      initialNoteText?: string;
      defaultBookId?: string | null;
    }
  | { type: 'media_captured' }
  | { type: 'transcription_succeeded'; text: string; provider?: string; requestId?: string }
  | { type: 'ocr_succeeded'; text: string; provider?: string; requestId?: string }
  | { type: 'transcription_failed'; message: string; code?: string; requestId?: string }
  | { type: 'ocr_failed'; message: string; code?: string; requestId?: string }
  | { type: 'quote_edited'; text: string }
  | { type: 'note_edited'; text: string }
  | { type: 'match_requested'; requestId?: string }
  | { type: 'match_resolved'; result: CaptureMatch; requestId?: string }
  | { type: 'match_failed'; message: string; code?: string; requestId?: string }
  | { type: 'target_selected'; target: CaptureTarget }
  | { type: 'save_requested'; requestId?: string }
  | { type: 'save_succeeded'; savedAt?: number; requestId?: string }
  | { type: 'save_failed'; message: string; code?: string; requestId?: string }
  | { type: 'retry' }
  | { type: 'discard' };

export const MAX_QUOTE_CHARS = 10_000;
export const MAX_NOTE_CHARS = 10_000;
export const MAX_CAPTURE_ID_CHARS = 128;
export const MAX_MATCH_CANDIDATES = 20;

const EDITABLE_STATUSES: ReadonlySet<CaptureStatus> = new Set([
  'idle',
  'drafting',
  'recording',
  'uploading',
  'transcribing',
  'ocr',
  'editing',
  'matching',
  'ready_to_save',
  'failed',
]);

const TERMINAL_STATUSES: ReadonlySet<CaptureStatus> = new Set(['saved', 'discarded']);

export interface CreateCaptureDraftOptions {
  /** Required and stable: becomes the saved item's id / idempotency key. */
  captureId: string;
  mode: CaptureMode;
  /** Preselected book (e.g. the book currently open). Never overrides an explicit choice. */
  defaultBookId?: string | null;
  initialQuoteText?: string;
  initialNoteText?: string;
  provider?: string;
}

function assertValidMode(mode: string): asserts mode is CaptureMode {
  if (mode !== 'voice' && mode !== 'photo' && mode !== 'share') {
    throw new TypeError(`Invalid capture mode: ${String(mode)}`);
  }
}

function assertValidBookId(bookId: string, field: string): string {
  if (typeof bookId !== 'string' || bookId.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return bookId.trim();
}

function assertWithinLimit(text: string, limit: number, field: string): void {
  if (typeof text !== 'string') throw new TypeError(`${field} must be a string`);
  if (text.length > limit) {
    throw new RangeError(`${field} exceeds ${limit} characters`);
  }
}

/**
 * Create a fresh draft in `idle`. Throws (rather than partially applies)
 * on an empty/oversized capture id, an unknown mode, an empty default
 * book id, or oversized initial text — creation is atomic.
 */
export function createCaptureDraft(options: CreateCaptureDraftOptions): CaptureDraftState {
  if (!options || typeof options.captureId !== 'string' || options.captureId.trim().length === 0) {
    throw new TypeError('captureId must be a non-empty string');
  }
  const captureId = options.captureId.trim();
  if (captureId.length > MAX_CAPTURE_ID_CHARS) {
    throw new RangeError(`captureId exceeds ${MAX_CAPTURE_ID_CHARS} characters`);
  }
  assertValidMode(options.mode);
  const quoteText = options.initialQuoteText ?? '';
  const noteText = options.initialNoteText ?? '';
  assertWithinLimit(quoteText, MAX_QUOTE_CHARS, 'initialQuoteText');
  assertWithinLimit(noteText, MAX_NOTE_CHARS, 'initialNoteText');
  const defaultBookId =
    options.defaultBookId === undefined || options.defaultBookId === null
      ? null
      : assertValidBookId(options.defaultBookId, 'defaultBookId');

  return {
    captureId,
    idempotencyKey: captureId,
    mode: options.mode,
    status: 'idle',
    quoteText,
    noteText,
    target: defaultBookId !== null ? { kind: 'book', bookId: defaultBookId } : { kind: 'unsorted' },
    targetExplicit: false,
    defaultBookId,
    match: null,
    candidates: [],
    provider: options.provider,
    error: null,
    failureStage: null,
    pendingRequest: null,
    pendingSave: null,
    savedItem: null,
    userEditedQuote: quoteText.length > 0,
    userEditedNote: noteText.length > 0,
    transcriptionAttempts: 0,
    matchAttempts: 0,
    saveAttempts: 0,
  };
}

/**
 * Create a share-mode draft from an inbox item's already-sanitized text.
 * The text is repaired (idempotently) and lands as the quote; the caller
 * decides the quote/note split for anything more involved. The URL is not
 * copied into the draft — keep it on the inbox item for provenance.
 */
export function createShareCaptureDraft(input: {
  captureId: string;
  text: string;
  defaultBookId?: string | null;
}): CaptureDraftState {
  return createCaptureDraft({
    captureId: input.captureId,
    mode: 'share',
    defaultBookId: input.defaultBookId ?? null,
    initialQuoteText: repairCapturedText(typeof input.text === 'string' ? input.text : ''),
  });
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function hasQuoteText(state: CaptureDraftState): boolean {
  return state.quoteText.trim().length > 0;
}

export function hasNoteText(state: CaptureDraftState): boolean {
  return state.noteText.trim().length > 0;
}

export function hasCaptureText(state: CaptureDraftState): boolean {
  return hasQuoteText(state) || hasNoteText(state);
}

export function getCaptureError(state: CaptureDraftState): CaptureError | null {
  return state.error;
}

export function getSavedCapture(state: CaptureDraftState): SavedCapture | null {
  return state.savedItem;
}

export function isCaptureSaved(state: CaptureDraftState): boolean {
  return state.status === 'saved' && state.savedItem !== null;
}

export function isCaptureDiscarded(state: CaptureDraftState): boolean {
  return state.status === 'discarded';
}

export type SaveBlocker =
  | 'already_saved'
  | 'discarded'
  | 'save_in_progress'
  | 'not_ready'
  | 'empty_text'
  | 'too_large'
  | 'ambiguous_match_requires_choice';

const SAVABLE_STATUSES: ReadonlySet<CaptureStatus> = new Set(['editing', 'ready_to_save']);

/**
 * The target a save would use right now, or null when no save is
 * legitimate yet (ambiguous match with no explicit choice). Precedence:
 * an explicit user choice always wins; otherwise a placed match wins;
 * otherwise the default book (only before any match verdict); otherwise
 * Unsorted (no match / no_match). The default book never beats an
 * ambiguous match.
 */
export function resolveSaveTarget(state: CaptureDraftState): CaptureTarget | null {
  if (state.targetExplicit) return state.target;
  const match = state.match;
  if (match !== null && match.kind === 'placed') {
    return { kind: 'book', bookId: match.candidate.bookId };
  }
  if (match !== null && match.kind === 'ambiguous') return null;
  if (match !== null && match.kind === 'no_match') return { kind: 'unsorted' };
  if (state.defaultBookId !== null) return { kind: 'book', bookId: state.defaultBookId };
  return { kind: 'unsorted' };
}

/** Every reason this draft cannot be saved right now ([] means it can). */
export function getSaveBlockers(state: CaptureDraftState): SaveBlocker[] {
  const blockers: SaveBlocker[] = [];
  if (state.status === 'saved') blockers.push('already_saved');
  else if (state.status === 'discarded') blockers.push('discarded');
  else if (state.status === 'saving') blockers.push('save_in_progress');
  else if (!SAVABLE_STATUSES.has(state.status)) blockers.push('not_ready');

  if (!hasCaptureText(state)) blockers.push('empty_text');
  if (state.quoteText.length > MAX_QUOTE_CHARS || state.noteText.length > MAX_NOTE_CHARS) {
    blockers.push('too_large');
  }
  if (resolveSaveTarget(state) === null && state.match?.kind === 'ambiguous') {
    blockers.push('ambiguous_match_requires_choice');
  }
  return blockers;
}

export function canSave(state: CaptureDraftState): boolean {
  return getSaveBlockers(state).length === 0;
}

export function savedKindFor(target: CaptureTarget, quoteText: string): SavedCaptureKind {
  const hasQuote = quoteText.trim().length > 0;
  if (target.kind === 'book') return hasQuote ? 'highlight' : 'book-note';
  return hasQuote ? 'unsorted-quote' : 'unsorted-note';
}

/**
 * Build the saved item for the frozen pending snapshot (while `saving`),
 * or for the current draft when it is savable. Once saved, returns the
 * existing `savedItem` unchanged, so building is idempotent across the
 * save acknowledgement. The storage layer should persist exactly this
 * object upserted by `id`/`idempotencyKey`.
 */
export function buildSavedCapture(
  state: CaptureDraftState,
  savedAt: number | null = null
): SavedCapture | null {
  if (state.savedItem !== null) return state.savedItem;
  const snapshot = state.pendingSave;
  if (snapshot === null) {
    if (!canSave(state)) return null;
    const target = resolveSaveTarget(state);
    if (target === null) return null;
    return makeSavedCapture(state, snapshotFromState(state, target), savedAt);
  }
  return makeSavedCapture(state, snapshot, savedAt);
}

function snapshotFromState(
  state: CaptureDraftState,
  target: CaptureTarget
): PendingSaveSnapshot {
  return { quoteText: state.quoteText, noteText: state.noteText, target, match: state.match };
}

function makeSavedCapture(
  state: CaptureDraftState,
  snapshot: PendingSaveSnapshot,
  savedAt: number | null
): SavedCapture {
  return {
    id: state.captureId,
    captureId: state.captureId,
    idempotencyKey: state.idempotencyKey,
    mode: state.mode,
    kind: savedKindFor(snapshot.target, snapshot.quoteText),
    quoteText: snapshot.quoteText,
    noteText: snapshot.noteText,
    target: snapshot.target,
    provider: state.provider,
    match: snapshot.match,
    savedAt,
  };
}

// ---------------------------------------------------------------------------
// Reducer helpers
// ---------------------------------------------------------------------------

function isTerminal(state: CaptureDraftState): boolean {
  return TERMINAL_STATUSES.has(state.status);
}

function requestMatches(
  state: CaptureDraftState,
  kind: PendingRequest['kind'],
  requestId: string | undefined
): boolean {
  if (requestId === undefined) return state.pendingRequest?.kind === kind;
  return state.pendingRequest !== null && state.pendingRequest.kind === kind && state.pendingRequest.requestId === requestId;
}

function failure(
  state: CaptureDraftState,
  stage: CaptureFailureStage,
  code: string,
  message: string,
  patch: Partial<CaptureDraftState> = {}
): CaptureDraftState {
  return {
    ...state,
    ...patch,
    status: 'failed',
    failureStage: stage,
    error: { stage, code, message },
    pendingRequest: null,
  };
}

/** Sanitize + cap a matcher verdict; degenerate verdicts degrade safely. */
function normalizeMatch(result: CaptureMatch): CaptureMatch {
  if (!result || typeof result !== 'object') return { kind: 'no_match' };
  if (result.kind === 'placed') {
    const bookId = result.candidate?.bookId;
    if (typeof bookId === 'string' && bookId.trim().length > 0) {
      return { kind: 'placed', candidate: { ...result.candidate, bookId: bookId.trim() } };
    }
    return { kind: 'no_match' };
  }
  if (result.kind === 'ambiguous') {
    const seen = new Set<string>();
    const candidates: MatchCandidate[] = [];
    for (const candidate of result.candidates ?? []) {
      if (candidates.length >= MAX_MATCH_CANDIDATES) break;
      if (!candidate || typeof candidate.bookId !== 'string') continue;
      const bookId = candidate.bookId.trim();
      if (bookId.length === 0 || seen.has(bookId)) continue;
      seen.add(bookId);
      candidates.push({ ...candidate, bookId });
    }
    if (candidates.length === 0) return { kind: 'no_match' };
    if (candidates.length === 1) return { kind: 'placed', candidate: candidates[0] };
    return { kind: 'ambiguous', candidates };
  }
  return { kind: 'no_match' };
}

function candidatesOf(match: CaptureMatch): readonly MatchCandidate[] {
  if (match.kind === 'placed') return [match.candidate];
  if (match.kind === 'ambiguous') return match.candidates;
  return [];
}

function transcriptionStatusFor(mode: CaptureMode): CaptureStatus {
  return mode === 'photo' ? 'ocr' : 'transcribing';
}

/**
 * Start a transcription attempt (from media capture, or a retry of the
 * same media after a transcription/OCR failure). The user-edited flag is
 * deliberately NOT reset here — neither on a retry nor on a fresh
 * capture — so text typed before or during an attempt survives its
 * failure and is still protected when the retried transcript arrives
 * (see applyTranscription). The flag is monotonic for the life of one
 * draft; starting over is a new draft (new capture id), whose flag starts
 * false unless preset text was supplied at creation.
 */
function beginTranscription(state: CaptureDraftState): CaptureDraftState {
  const attempts = state.transcriptionAttempts + 1;
  return {
    ...state,
    status: transcriptionStatusFor(state.mode),
    pendingRequest: {
      kind: 'transcription',
      requestId: `${state.captureId}:transcription:${attempts}`,
    },
    transcriptionAttempts: attempts,
    error: null,
    failureStage: null,
  };
}

function applyTranscription(
  state: CaptureDraftState,
  event: Extract<CaptureEvent, { type: 'transcription_succeeded' | 'ocr_succeeded' }>
): CaptureDraftState {
  const allowed =
    state.status === 'recording' ||
    state.status === 'uploading' ||
    state.status === 'transcribing' ||
    state.status === 'ocr' ||
    (state.status === 'editing' && state.pendingRequest?.kind === 'transcription');
  if (!allowed || !requestMatches(state, 'transcription', event.requestId)) return state;

  const stage: CaptureFailureStage = event.type === 'ocr_succeeded' ? 'ocr' : 'transcription';
  const repaired = repairCapturedText(typeof event.text === 'string' ? event.text : '');
  if (repaired.length > MAX_QUOTE_CHARS) {
    return failure(state, stage, 'too_large', `Transcribed text exceeds ${MAX_QUOTE_CHARS} characters`);
  }

  return {
    ...state,
    status: 'editing',
    // Never overwrite text the user already typed while this was in flight.
    quoteText: state.userEditedQuote ? state.quoteText : repaired,
    provider: event.provider ?? state.provider,
    error: null,
    failureStage: null,
    pendingRequest: null,
  };
}

function applyTranscriptionFailure(
  state: CaptureDraftState,
  event: Extract<CaptureEvent, { type: 'transcription_failed' | 'ocr_failed' }>
): CaptureDraftState {
  const allowed =
    state.status === 'recording' ||
    state.status === 'uploading' ||
    state.status === 'transcribing' ||
    state.status === 'ocr' ||
    (state.status === 'editing' && state.pendingRequest?.kind === 'transcription');
  if (!allowed || !requestMatches(state, 'transcription', event.requestId)) return state;
  const stage: CaptureFailureStage = event.type === 'ocr_failed' ? 'ocr' : 'transcription';
  return failure(state, stage, event.code ?? (stage === 'ocr' ? 'ocr_failed' : 'transcription_failed'), event.message);
}

function applyTextEdit(
  state: CaptureDraftState,
  field: 'quote' | 'note',
  text: string
): CaptureDraftState {
  if (!EDITABLE_STATUSES.has(state.status) || isTerminal(state)) return state;
  if (typeof text !== 'string') return state;

  const limit = field === 'quote' ? MAX_QUOTE_CHARS : MAX_NOTE_CHARS;
  if (text.length > limit) {
    // Atomic reject: previous text/status untouched, error surfaced.
    return {
      ...state,
      error: { stage: 'editing', code: 'too_large', message: `Text exceeds ${limit} characters` },
    };
  }

  const clearsMatch =
    field === 'quote' && (state.match !== null || state.status === 'matching' || state.status === 'ready_to_save');

  const next: CaptureDraftState = {
    ...state,
    quoteText: field === 'quote' ? text : state.quoteText,
    noteText: field === 'note' ? text : state.noteText,
    userEditedQuote: field === 'quote' ? true : state.userEditedQuote,
    userEditedNote: field === 'note' ? true : state.userEditedNote,
    error: state.error?.code === 'too_large' ? null : state.error,
  };

  if (state.status === 'idle') next.status = 'drafting';
  else if (state.status === 'drafting') next.status = 'editing';
  else if (state.status === 'failed') {
    // Typing is a manual recovery path out of a failed stage.
    next.status = 'editing';
    next.error = null;
    next.failureStage = null;
  }

  if (clearsMatch) {
    next.match = null;
    next.candidates = [];
    if (next.status === 'matching' || next.status === 'ready_to_save') next.status = 'editing';
    if (next.pendingRequest?.kind === 'match') next.pendingRequest = null;
  }
  return next;
}

/**
 * Advance the capture draft by one event. Pure: never mutates `state`.
 * Ignored events (wrong status, stale requestId, terminal state,
 * duplicate save tap, oversized no-op edits aside) return `state` as-is.
 */
export function reduceCapture(state: CaptureDraftState, event: CaptureEvent): CaptureDraftState {
  if (!event || typeof event.type !== 'string') return state;

  switch (event.type) {
    case 'start': {
      if (state.status !== 'idle') return state;
      const mode = event.mode ?? state.mode;
      // The reducer is total: malformed start payloads are rejected
      // atomically instead of throwing (the factory throws, by design).
      if (mode !== 'voice' && mode !== 'photo' && mode !== 'share') return state;
      const quoteText = event.initialQuoteText ?? state.quoteText;
      const noteText = event.initialNoteText ?? state.noteText;
      if (
        typeof quoteText !== 'string' ||
        typeof noteText !== 'string' ||
        quoteText.length > MAX_QUOTE_CHARS ||
        noteText.length > MAX_NOTE_CHARS
      ) {
        return {
          ...state,
          error: { stage: 'editing', code: 'too_large', message: 'Initial capture text is too large' },
        };
      }
      const defaultBookId =
        event.defaultBookId === undefined
          ? state.defaultBookId
          : event.defaultBookId === null
            ? null
            : typeof event.defaultBookId === 'string' && event.defaultBookId.trim().length > 0
              ? event.defaultBookId.trim()
              : state.defaultBookId;
      const giftedText = quoteText.trim().length > 0 || noteText.trim().length > 0;
      return {
        ...state,
        mode,
        quoteText,
        noteText,
        defaultBookId,
        target: state.targetExplicit
          ? state.target
          : defaultBookId !== null
            ? { kind: 'book', bookId: defaultBookId }
            : { kind: 'unsorted' },
        userEditedQuote: state.userEditedQuote || quoteText.length > 0,
        userEditedNote: state.userEditedNote || noteText.length > 0,
        status:
          mode === 'voice'
            ? 'recording'
            : mode === 'photo'
              ? 'uploading'
              : giftedText
                ? 'editing'
                : 'drafting',
      };
    }

    case 'media_captured': {
      if (state.status === 'recording') return { ...state, status: 'uploading' };
      if (state.status === 'uploading') return beginTranscription(state);
      if (state.status === 'drafting') return { ...state, status: 'editing' };
      return state;
    }

    case 'transcription_succeeded':
    case 'ocr_succeeded':
      return applyTranscription(state, event);

    case 'transcription_failed':
    case 'ocr_failed':
      return applyTranscriptionFailure(state, event);

    case 'quote_edited':
      return applyTextEdit(state, 'quote', event.text);

    case 'note_edited':
      return applyTextEdit(state, 'note', event.text);

    case 'match_requested': {
      if (state.status !== 'editing' && state.status !== 'ready_to_save') return state;
      if (!hasQuoteText(state)) {
        return {
          ...state,
          error: { stage: 'matching', code: 'no_quote_to_match', message: 'A quote is required before matching' },
        };
      }
      const attempts = state.matchAttempts + 1;
      return {
        ...state,
        status: 'matching',
        matchAttempts: attempts,
        pendingRequest: {
          kind: 'match',
          requestId: event.requestId ?? `${state.captureId}:match:${attempts}`,
        },
        error: null,
      };
    }

    case 'match_resolved': {
      if (state.status !== 'matching' || !requestMatches(state, 'match', event.requestId)) return state;
      const match = normalizeMatch(event.result);
      return {
        ...state,
        status: 'ready_to_save',
        match,
        candidates: candidatesOf(match),
        pendingRequest: null,
        error: null,
        // Deliberately untouched: target, targetExplicit, defaultBookId.
      };
    }

    case 'match_failed': {
      if (state.status !== 'matching' || !requestMatches(state, 'match', event.requestId)) return state;
      return failure(state, 'matching', event.code ?? 'match_failed', event.message);
    }

    case 'target_selected': {
      if (state.status === 'saving' || isTerminal(state)) return state;
      const target = event.target;
      if (!target || (target.kind !== 'unsorted' && target.kind !== 'book')) return state;
      if (target.kind === 'book') {
        if (typeof target.bookId !== 'string' || target.bookId.trim().length === 0) return state;
        return {
          ...state,
          target: { kind: 'book', bookId: target.bookId.trim() },
          targetExplicit: true,
          error: state.error?.code === 'too_large' ? state.error : null,
        };
      }
      return {
        ...state,
        target: { kind: 'unsorted' },
        targetExplicit: true,
        error: state.error?.code === 'too_large' ? state.error : null,
      };
    }

    case 'save_requested': {
      // Duplicate tap while saving/saved (and any un-savable state): no-op.
      if (!canSave(state)) return state;
      const attempts = state.saveAttempts + 1;
      const target = resolveSaveTarget(state);
      if (target === null) return state;
      return {
        ...state,
        status: 'saving',
        saveAttempts: attempts,
        pendingSave: snapshotFromState(state, target),
        pendingRequest: {
          kind: 'save',
          requestId: event.requestId ?? `${state.captureId}:save:${attempts}`,
        },
        error: null,
        failureStage: null,
      };
    }

    case 'save_succeeded': {
      if (state.status !== 'saving' || !requestMatches(state, 'save', event.requestId)) return state;
      const savedAt =
        typeof event.savedAt === 'number' && Number.isFinite(event.savedAt) ? event.savedAt : null;
      const savedItem = buildSavedCapture(state, savedAt);
      if (savedItem === null) return state;
      return {
        ...state,
        status: 'saved',
        savedItem,
        pendingRequest: null,
        pendingSave: null,
        error: null,
        failureStage: null,
      };
    }

    case 'save_failed': {
      if (state.status !== 'saving' || !requestMatches(state, 'save', event.requestId)) return state;
      return failure(
        state,
        'save',
        event.code ?? 'save_failed',
        event.message,
        { pendingSave: null }
      );
    }

    case 'retry': {
      if (state.status !== 'failed' || state.failureStage === null) return state;
      if (state.failureStage === 'transcription' || state.failureStage === 'ocr') {
        return beginTranscription(state);
      }
      if (state.failureStage === 'matching') {
        return { ...state, status: 'editing', error: null, failureStage: null };
      }
      // Save retry: back to ready_to_save for an explicit new save tap.
      // The capture id / idempotency key is unchanged, so a save that
      // actually landed despite the ambiguous failure upserts onto the
      // same item instead of creating a second one.
      return {
        ...state,
        status: hasCaptureText(state) ? 'ready_to_save' : 'editing',
        error: null,
        failureStage: null,
        pendingSave: null,
      };
    }

    case 'discard': {
      // A saved capture is already persisted; discarding the (gone)
      // draft must not unsave it. Discarding twice is a no-op. While a
      // save is in flight (`saving`), discard is ignored: the server may
      // already be committing the frozen snapshot, and orphaning it
      // would leave the UI claiming `discarded` for a saved item. The
      // draft can be discarded once the save resolves — either
      // `save_succeeded` (saved, stays saved) or `save_failed` (failed,
      // freely discardable with its idempotency key intact).
      if (isTerminal(state) || state.status === 'saving') return state;
      return {
        ...state,
        status: 'discarded',
        pendingRequest: null,
        pendingSave: null,
        match: null,
        candidates: [],
        error: null,
        failureStage: null,
      };
    }

    default:
      return state;
  }
}