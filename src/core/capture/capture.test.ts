import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PBT_OPTIONS } from '../../test/pbt';
import {
  buildSavedCapture,
  canSave,
  createCaptureDraft,
  createShareCaptureDraft,
  getSaveBlockers,
  hasCaptureText,
  reduceCapture,
  resolveSaveTarget,
  MAX_QUOTE_CHARS,
  type CaptureEvent,
  type CaptureMatch,
  type CaptureTarget,
} from './capture';
import { repairCapturedText } from './textCleanup';

const CAPTURE_ID = 'cap-1';

function applyAll(events: CaptureEvent[], start = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice', defaultBookId: 'book-default' })) {
  return events.reduce(reduceCapture, start);
}

function toEditingQuote(quote = 'a memorable line') {
  let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice', defaultBookId: 'book-default' });
  s = reduceCapture(s, { type: 'start' });
  s = reduceCapture(s, { type: 'media_captured' });
  s = reduceCapture(s, { type: 'media_captured' });
  s = reduceCapture(s, { type: 'transcription_succeeded', text: quote, provider: 'whisper-test' });
  return s;
}

describe('capture lifecycle examples', () => {
  it('voice success: record -> transcribe -> edit -> match placed -> save', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice', defaultBookId: 'book-default' });
    s = reduceCapture(s, { type: 'start' });
    expect(s.status).toBe('recording');
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('uploading');
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('transcribing');
    s = reduceCapture(s, { type: 'transcription_succeeded', text: '\u201Cexam-\nple line\u201D', provider: 'whisper-test' });
    expect(s.status).toBe('editing');
    expect(s.quoteText).toBe('"example line"');
    expect(s.provider).toBe('whisper-test');

    s = reduceCapture(s, { type: 'quote_edited', text: '"example line!"' });
    s = reduceCapture(s, { type: 'note_edited', text: 'my thought' });
    s = reduceCapture(s, { type: 'match_requested' });
    expect(s.status).toBe('matching');
    s = reduceCapture(s, {
      type: 'match_resolved',
      result: { kind: 'placed', candidate: { bookId: 'book-placed', score: 0.9 } },
    });
    expect(s.status).toBe('ready_to_save');
    // Placed match beats the default book for saving, but the stored
    // target itself only changes on an explicit target event.
    expect(resolveSaveTarget(s)).toEqual({ kind: 'book', bookId: 'book-placed' });
    expect(s.target).toEqual({ kind: 'book', bookId: 'book-default' });
    expect(s.targetExplicit).toBe(false);
    expect(canSave(s)).toBe(true);

    s = reduceCapture(s, { type: 'save_requested' });
    expect(s.status).toBe('saving');
    expect(s.pendingSave?.target).toEqual({ kind: 'book', bookId: 'book-placed' });
    const saving = s;
    // Duplicate tap while saving is a no-op.
    expect(reduceCapture(s, { type: 'save_requested' })).toBe(saving);

    s = reduceCapture(s, { type: 'save_succeeded', savedAt: 4242 });
    expect(s.status).toBe('saved');
    expect(s.savedItem).toMatchObject({
      id: CAPTURE_ID,
      captureId: CAPTURE_ID,
      idempotencyKey: CAPTURE_ID,
      kind: 'highlight',
      quoteText: '"example line!"',
      noteText: 'my thought',
      target: { kind: 'book', bookId: 'book-placed' },
      provider: 'whisper-test',
      savedAt: 4242,
    });
    // After saving, everything is a no-op — one saved identity, forever.
    const saved = s.savedItem;
    expect(reduceCapture(s, { type: 'save_requested' })).toBe(s);
    expect(reduceCapture(s, { type: 'save_succeeded', savedAt: 9999 })).toBe(s);
    expect(reduceCapture(s, { type: 'quote_edited', text: 'too late' })).toBe(s);
    expect(reduceCapture(s, { type: 'discard' })).toBe(s);
    expect(s.savedItem).toBe(saved);
  });

  it('photo OCR failure preserves the draft and retry completes', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'photo' });
    s = reduceCapture(s, { type: 'start' });
    expect(s.status).toBe('uploading');
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('ocr');
    s = reduceCapture(s, { type: 'note_edited', text: 'keep this note' });
    s = reduceCapture(s, { type: 'ocr_failed', message: 'engine unavailable' });
    expect(s.status).toBe('failed');
    expect(s.failureStage).toBe('ocr');
    expect(s.noteText).toBe('keep this note');

    s = reduceCapture(s, { type: 'retry' });
    expect(s.status).toBe('ocr');
    expect(s.error).toBeNull();
    s = reduceCapture(s, { type: 'ocr_succeeded', text: 'scanned\nline', provider: 'ocr-test' });
    expect(s.status).toBe('editing');
    expect(s.quoteText).toBe('scanned line');
    expect(s.noteText).toBe('keep this note');
  });

  it('unsorted save: share text with no match saves as an Unsorted quote', () => {
    let s = createShareCaptureDraft({ captureId: CAPTURE_ID, text: 'a shared line' });
    s = reduceCapture(s, { type: 'start' });
    expect(s.status).toBe('editing');
    s = reduceCapture(s, { type: 'match_requested' });
    s = reduceCapture(s, { type: 'match_resolved', result: { kind: 'no_match' } });
    expect(s.status).toBe('ready_to_save');
    expect(resolveSaveTarget(s)).toEqual({ kind: 'unsorted' });
    expect(canSave(s)).toBe(true);
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_succeeded' });
    expect(s.savedItem).toMatchObject({ kind: 'unsorted-quote', target: { kind: 'unsorted' }, savedAt: null });
  });

  it('ambiguous match blocks saving until an explicit target (or Unsorted) is chosen', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'match_requested' });
    s = reduceCapture(s, {
      type: 'match_resolved',
      result: {
        kind: 'ambiguous',
        candidates: [{ bookId: 'book-a' }, { bookId: 'book-b' }],
      },
    });
    expect(s.status).toBe('ready_to_save');
    // The default book must not silently win over an ambiguous match.
    expect(canSave(s)).toBe(false);
    expect(getSaveBlockers(s)).toContain('ambiguous_match_requires_choice');
    expect(reduceCapture(s, { type: 'save_requested' })).toBe(s);

    s = reduceCapture(s, { type: 'target_selected', target: { kind: 'unsorted' } });
    expect(canSave(s)).toBe(true);
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_succeeded' });
    expect(s.savedItem?.target).toEqual({ kind: 'unsorted' });
  });

  it('save failure preserves the draft; retry reuses the same identity', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'target_selected', target: { kind: 'book', bookId: 'book-a' } });
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_failed', message: 'response lost' });
    expect(s.status).toBe('failed');
    expect(s.failureStage).toBe('save');
    expect(s.quoteText).toBe('a memorable line');
    expect(s.savedItem).toBeNull();

    s = reduceCapture(s, { type: 'retry' });
    expect(s.status).toBe('ready_to_save');
    expect(s.captureId).toBe(CAPTURE_ID);
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_succeeded' });
    expect(s.savedItem?.id).toBe(CAPTURE_ID);
    expect(buildSavedCapture(s)?.id).toBe(CAPTURE_ID);
  });

  it('whitespace-only text cannot save; note-only can', () => {
    let s = toEditingQuote('   ');
    expect(hasCaptureText(s)).toBe(false);
    expect(canSave(s)).toBe(false);
    expect(getSaveBlockers(s)).toContain('empty_text');

    s = reduceCapture(s, { type: 'note_edited', text: 'only a note' });
    expect(canSave(s)).toBe(true);
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_succeeded' });
    expect(s.savedItem).toMatchObject({ kind: 'book-note', quoteText: '', noteText: 'only a note' });
  });

  it('a late transcription never overwrites text typed while it was in flight', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice' });
    s = reduceCapture(s, { type: 'start' });
    s = reduceCapture(s, { type: 'media_captured' });
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('transcribing');
    s = reduceCapture(s, { type: 'quote_edited', text: 'typed by hand' });
    s = reduceCapture(s, { type: 'transcription_succeeded', text: 'engine words', provider: 'whisper-test' });
    expect(s.status).toBe('editing');
    expect(s.quoteText).toBe('typed by hand');
    expect(s.provider).toBe('whisper-test');
  });

  it('retry after transcription failure preserves text typed during the attempt (voice)', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice' });
    s = reduceCapture(s, { type: 'start' });
    s = reduceCapture(s, { type: 'media_captured' });
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('transcribing');
    s = reduceCapture(s, { type: 'quote_edited', text: 'typed by hand' });
    s = reduceCapture(s, { type: 'transcription_failed', message: 'mic died' });
    expect(s.status).toBe('failed');
    expect(s.quoteText).toBe('typed by hand');
    expect(s.userEditedQuote).toBe(true);

    s = reduceCapture(s, { type: 'retry' });
    expect(s.status).toBe('transcribing');
    // Regression: retry must not reset the user-edited flag.
    expect(s.userEditedQuote).toBe(true);
    s = reduceCapture(s, { type: 'transcription_succeeded', text: 'engine words', provider: 'whisper-test' });
    expect(s.status).toBe('editing');
    expect(s.quoteText).toBe('typed by hand');
    expect(s.provider).toBe('whisper-test');
  });

  it('retry after OCR failure preserves text typed during the attempt (photo)', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'photo' });
    s = reduceCapture(s, { type: 'start' });
    s = reduceCapture(s, { type: 'media_captured' });
    expect(s.status).toBe('ocr');
    s = reduceCapture(s, { type: 'quote_edited', text: 'typed under the photo' });
    s = reduceCapture(s, { type: 'ocr_failed', message: 'engine unavailable' });
    expect(s.status).toBe('failed');
    expect(s.userEditedQuote).toBe(true);

    s = reduceCapture(s, { type: 'retry' });
    expect(s.status).toBe('ocr');
    expect(s.userEditedQuote).toBe(true);
    s = reduceCapture(s, { type: 'ocr_succeeded', text: 'scanned words', provider: 'ocr-test' });
    expect(s.status).toBe('editing');
    expect(s.quoteText).toBe('typed under the photo');
  });

  it('discard during saving is ignored; the late success saves exactly once', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'target_selected', target: { kind: 'book', bookId: 'book-a' } });
    s = reduceCapture(s, { type: 'save_requested' });
    expect(s.status).toBe('saving');

    const saving = s;
    // Regression: discard must not orphan the in-flight frozen save.
    expect(reduceCapture(s, { type: 'discard' })).toBe(saving);
    expect(s.pendingSave).not.toBeNull();

    s = reduceCapture(s, { type: 'save_succeeded', savedAt: 777 });
    expect(s.status).toBe('saved');
    expect(s.savedItem).toMatchObject({ id: CAPTURE_ID, target: { kind: 'book', bookId: 'book-a' } });
    const savedItem = s.savedItem;
    expect(reduceCapture(s, { type: 'discard' })).toBe(s);
    expect(s.savedItem).toBe(savedItem);
  });

  it('discard after save_failed works and keeps the idempotency key', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'save_requested' });
    s = reduceCapture(s, { type: 'save_failed', message: 'response lost' });
    expect(s.status).toBe('failed');

    s = reduceCapture(s, { type: 'discard' });
    expect(s.status).toBe('discarded');
    expect(s.captureId).toBe(CAPTURE_ID);
    expect(s.idempotencyKey).toBe(CAPTURE_ID);
    expect(s.savedItem).toBeNull();
    expect(reduceCapture(s, { type: 'save_succeeded' })).toBe(s);
  });
  it('late results after discard are ignored', () => {
    let s = createCaptureDraft({ captureId: CAPTURE_ID, mode: 'voice' });
    s = reduceCapture(s, { type: 'start' });
    s = reduceCapture(s, { type: 'discard' });
    expect(s.status).toBe('discarded');
    expect(reduceCapture(s, { type: 'transcription_succeeded', text: 'late' })).toBe(s);
    expect(reduceCapture(s, { type: 'transcription_failed', message: 'late' })).toBe(s);
    expect(reduceCapture(s, { type: 'save_succeeded' })).toBe(s);
  });

  it('editing the quote invalidates a match; editing the note does not', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'match_requested' });
    s = reduceCapture(s, { type: 'match_resolved', result: { kind: 'placed', candidate: { bookId: 'book-a' } } });
    expect(s.status).toBe('ready_to_save');
    s = reduceCapture(s, { type: 'note_edited', text: 'still matched' });
    expect(s.status).toBe('ready_to_save');
    expect(s.match?.kind).toBe('placed');
    s = reduceCapture(s, { type: 'quote_edited', text: 'changed quote' });
    expect(s.status).toBe('editing');
    expect(s.match).toBeNull();
  });

  it('stale request ids are ignored', () => {
    let s = toEditingQuote();
    s = reduceCapture(s, { type: 'match_requested', requestId: 'match-1' });
    expect(reduceCapture(s, { type: 'match_resolved', result: { kind: 'no_match' }, requestId: 'match-0' })).toBe(s);
    s = reduceCapture(s, { type: 'match_resolved', result: { kind: 'no_match' }, requestId: 'match-1' });
    expect(s.status).toBe('ready_to_save');
  });

  it('oversized edits are rejected atomically', () => {
    const s = toEditingQuote('keep me');
    const after = reduceCapture(s, { type: 'quote_edited', text: 'x'.repeat(MAX_QUOTE_CHARS + 1) });
    expect(after.quoteText).toBe('keep me');
    expect(after.status).toBe(s.status);
    expect(after.error).toMatchObject({ code: 'too_large' });
  });

  it('never mutates its input state', () => {
    const s = toEditingQuote();
    const snapshot = structuredClone(s);
    applyAll(
      [
        { type: 'match_requested' },
        { type: 'match_resolved', result: { kind: 'ambiguous', candidates: [{ bookId: 'a' }, { bookId: 'b' }] } },
        { type: 'target_selected', target: { kind: 'unsorted' } },
        { type: 'save_requested' },
        { type: 'save_failed', message: 'boom' },
      ],
      s
    );
    expect(s).toEqual(snapshot);
  });
});

// ---------------------------------------------------------------------------
// Model-based state-machine property
// ---------------------------------------------------------------------------

const TEXT_CHOICES = ['', '   ', 'hello world', '"quoted" line', 'exam-\nple', 'a note', '\u201Ccurly\u201D'];
const REQUEST_IDS: Array<string | undefined> = [
  undefined,
  `${CAPTURE_ID}:transcription:1`,
  `${CAPTURE_ID}:transcription:2`,
  `${CAPTURE_ID}:match:1`,
  `${CAPTURE_ID}:match:2`,
  `${CAPTURE_ID}:save:1`,
  `${CAPTURE_ID}:save:2`,
  'bogus',
];

const textArb = fc.oneof(
  fc.constantFrom(...TEXT_CHOICES),
  fc.constant('x'.repeat(MAX_QUOTE_CHARS + 5))
);
const requestIdArb = fc.constantFrom(...REQUEST_IDS);
const targetArb: fc.Arbitrary<CaptureTarget> = fc.oneof(
  fc.constant({ kind: 'unsorted' } as CaptureTarget),
  fc.constantFrom('book-a', 'book-b', 'book-default').map((bookId): CaptureTarget => ({ kind: 'book', bookId }))
);
const matchArb: fc.Arbitrary<CaptureMatch> = fc.oneof(
  fc.constant({ kind: 'placed', candidate: { bookId: 'book-a' } } as CaptureMatch),
  fc.constant({ kind: 'placed', candidate: { bookId: 'book-b' } } as CaptureMatch),
  fc.constant({
    kind: 'ambiguous',
    candidates: [{ bookId: 'book-a' }, { bookId: 'book-b' }],
  } as CaptureMatch),
  fc.constant({ kind: 'ambiguous', candidates: [{ bookId: 'book-a' }] } as CaptureMatch),
  fc.constant({ kind: 'no_match' } as CaptureMatch)
);

const eventArb: fc.Arbitrary<CaptureEvent> = fc.oneof(
  fc.constant({ type: 'start' } as CaptureEvent),
  fc.record({ mode: fc.constantFrom('voice' as const, 'photo' as const, 'share' as const) }).map(({ mode }) => ({ type: 'start', mode }) as CaptureEvent),
  fc.constant({ type: 'media_captured' } as CaptureEvent),
  fc.record({ text: textArb, provider: fc.constantFrom('p1', 'p2', undefined as string | undefined), requestId: requestIdArb })
    .map(({ text, provider, requestId }) => ({ type: 'transcription_succeeded', text, provider, requestId }) as CaptureEvent),
  fc.record({ text: textArb, requestId: requestIdArb })
    .map(({ text, requestId }) => ({ type: 'ocr_succeeded', text, provider: 'ocr-p', requestId }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'transcription_failed', message: 'mic died', requestId }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'ocr_failed', message: 'ocr died', requestId }) as CaptureEvent),
  fc.record({ text: textArb }).map(({ text }) => ({ type: 'quote_edited', text }) as CaptureEvent),
  fc.record({ text: textArb }).map(({ text }) => ({ type: 'note_edited', text }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'match_requested', requestId }) as CaptureEvent),
  fc.record({ result: matchArb, requestId: requestIdArb }).map(({ result, requestId }) => ({ type: 'match_resolved', result, requestId }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'match_failed', message: 'matcher down', requestId }) as CaptureEvent),
  fc.record({ target: targetArb }).map(({ target }) => ({ type: 'target_selected', target }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'save_requested', requestId }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'save_succeeded', savedAt: 123, requestId }) as CaptureEvent),
  fc.record({ requestId: requestIdArb }).map(({ requestId }) => ({ type: 'save_failed', message: 'lost response', requestId }) as CaptureEvent),
  fc.constant({ type: 'retry' } as CaptureEvent),
  fc.constant({ type: 'discard' } as CaptureEvent)
);

const EDITABLE = new Set(['idle', 'drafting', 'recording', 'uploading', 'transcribing', 'ocr', 'editing', 'matching', 'ready_to_save', 'failed']);

describe('capture state machine property', () => {
  it('random event sequences never break save/draft invariants', () => {
    fc.assert(
      fc.property(
        fc.array(eventArb, { minLength: 0, maxLength: 32 }),
        fc.constantFrom('voice' as const, 'photo' as const, 'share' as const),
        (events, mode) => {
          let state = createCaptureDraft({ captureId: CAPTURE_ID, mode, defaultBookId: 'book-default' });
          let firstSavedItem: typeof state.savedItem = null;

          for (const event of events) {
            const prev = state;
            const prevSnapshot = structuredClone(prev);
            const next = reduceCapture(prev, event);

            // Purity: input untouched.
            expect(prev).toEqual(prevSnapshot);

            // Terminal states are sticky (same reference out).
            if (prev.status === 'saved' || prev.status === 'discarded') {
              expect(next).toBe(prev);
              state = next;
              continue;
            }

            // Failure events preserve the draft text and target.
            if (
              event.type === 'transcription_failed' ||
              event.type === 'ocr_failed' ||
              event.type === 'match_failed' ||
              event.type === 'save_failed'
            ) {
              expect(next.quoteText).toBe(prev.quoteText);
              expect(next.noteText).toBe(prev.noteText);
              expect(next.target).toEqual(prev.target);
            }

            // Latest accepted user edits win.
            if ((event.type === 'quote_edited' || event.type === 'note_edited') && EDITABLE.has(prev.status)) {
              const limit = MAX_QUOTE_CHARS;
              if (event.text.length <= limit) {
                if (event.type === 'quote_edited') expect(next.quoteText).toBe(event.text);
                else expect(next.noteText).toBe(event.text);
              } else {
                // Atomic reject: previous text preserved.
                if (event.type === 'quote_edited') expect(next.quoteText).toBe(prev.quoteText);
                else expect(next.noteText).toBe(prev.noteText);
              }
            }

            // A transcription never overwrites a quote the user edited
            // during its session, and fills a clean quote with repaired text.
            if (
              (event.type === 'transcription_succeeded' || event.type === 'ocr_succeeded') &&
              next.status === 'editing' &&
              ['transcribing', 'ocr', 'recording', 'uploading', 'editing'].includes(prev.status) &&
              prev.pendingRequest?.kind === 'transcription'
            ) {
              if (prev.userEditedQuote) {
                expect(next.quoteText).toBe(prev.quoteText);
              } else if (repairCapturedText(event.text).length <= MAX_QUOTE_CHARS) {
                expect(next.quoteText).toBe(repairCapturedText(event.text));
              }
            }

            // User-edited flags are monotonic within a draft: no event
            // (retry, failure, fresh transcription attempt) may reset them.
            if (prev.userEditedQuote) expect(next.userEditedQuote).toBe(true);
            if (prev.userEditedNote) expect(next.userEditedNote).toBe(true);

            // Discard is ignored while a save is in flight.
            if (event.type === 'discard' && prev.status === 'saving') {
              expect(next).toBe(prev);
            }

            // Any user quote edit survives every later transcription
            // result for this draft, applied, failed, or ignored.
            if (
              (event.type === 'transcription_succeeded' || event.type === 'ocr_succeeded') &&
              prev.userEditedQuote
            ) {
              expect(next.quoteText).toBe(prev.quoteText);
            }

            // Target/default only change via their explicit events.
            if (event.type !== 'target_selected' && event.type !== 'start') {
              expect(next.target).toEqual(prev.target);
            }
            if (event.type !== 'target_selected') {
              expect(next.targetExplicit).toBe(prev.targetExplicit);
            }
            if (event.type !== 'start') {
              expect(next.defaultBookId).toBe(prev.defaultBookId);
            }

            // Ambiguous match: no saving without an explicit choice.
            if (next.match?.kind === 'ambiguous' && !next.targetExplicit) {
              expect(canSave(next)).toBe(false);
            }
            // Whitespace-only cannot save; savable implies text exists.
            if (canSave(next)) expect(hasCaptureText(next)).toBe(true);
            if (!hasCaptureText(next)) expect(canSave(next)).toBe(false);

            // At most one saved item, with the capture's stable identity,
            // reachable only from `saving`, and immutable thereafter.
            if (next.savedItem !== null) {
              expect(next.status).toBe('saved');
              expect(next.savedItem.id).toBe(CAPTURE_ID);
              expect(next.savedItem.idempotencyKey).toBe(CAPTURE_ID);
              expect(next.savedItem.quoteText.trim().length > 0 || next.savedItem.noteText.trim().length > 0).toBe(true);
              if (prev.savedItem !== null) {
                expect(next.savedItem).toBe(prev.savedItem);
              } else {
                expect(prev.status).toBe('saving');
                expect(prev.pendingSave).not.toBeNull();
                expect(next.savedItem.quoteText).toBe(prev.pendingSave!.quoteText);
                expect(next.savedItem.noteText).toBe(prev.pendingSave!.noteText);
                expect(next.savedItem.target).toEqual(prev.pendingSave!.target);
                if (firstSavedItem === null) firstSavedItem = structuredClone(next.savedItem);
              }
            } else {
              expect(next.status).not.toBe('saved');
            }

            // Saving always carries the frozen snapshot it will commit.
            if (next.status === 'saving') {
              expect(next.pendingSave).not.toBeNull();
              expect(resolveSaveTarget(next)).toEqual(next.pendingSave!.target);
            }

            state = next;
          }

          if (firstSavedItem !== null) {
            expect(state.savedItem).toEqual(firstSavedItem);
          }
        }
      ),
      PBT_OPTIONS
    );
  });
});