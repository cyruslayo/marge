/**
 * Capture Anywhere — pure domain layer.
 *
 * `capture.ts` is the draft state machine (voice / photo / share, match,
 * save), `textCleanup.ts` repairs OCR/transcript text, and `inbox.ts`
 * models sanitized share-inbox items. No DOM, network, or provider calls
 * live here; the app shell feeds events in and persists `SavedCapture`s.
 */
export * from './capture';
export * from './textCleanup';
export * from './inbox';