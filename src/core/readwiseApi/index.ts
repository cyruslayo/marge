/**
 * Readwise v2 API -> `ParsedImport` mapping (pure, no I/O).
 *
 * Deliberately emits `sourceKind: 'readwise-csv'` so API fetches and
 * CSV exports of the same account share capability flags and
 * `readwise-csv:<highlightId>` dedupe keys. See `./mapping` for the
 * full ordering/dedupe policy.
 */
export * from './types';
export * from './mapping';