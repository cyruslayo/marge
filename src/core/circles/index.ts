/**
 * Pure domain layer for Marge circles: edition-independent reading plans,
 * calendar/ICS export, reminder planning, and spoiler-safe catch-up
 * visibility. No platform APIs, no clock reads, no network — every function
 * is deterministic given its inputs, so the server, workers, and UI can all
 * share these rules and tests can pin them exactly.
 */

export * from './civilDate';
export * from './readingPlan';
export * from './calendar';
export * from './reminders';
export * from './visibility';