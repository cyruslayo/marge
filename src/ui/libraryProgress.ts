import type { StoredDocumentWithProgress } from '../workers/rpcTypes';

/** Fallback when the reader has not saved a percent yet: the high-water block. */
function highWaterPercent(doc: StoredDocumentWithProgress): number {
  if (doc.total_blocks <= 0) return 0;
  return Math.min(100, Math.round(((doc.high_water_block + 1) / doc.total_blocks) * 100));
}

/** Read share of the book, 0..100. Prefers the reader's char-weighted percent. */
export function progressOf(doc: StoredDocumentWithProgress): number {
  const pct = doc.progress_pct ?? highWaterPercent(doc);
  return Math.min(100, Math.max(0, pct));
}

export function isFinished(doc: StoredDocumentWithProgress): boolean {
  return doc.finished_at != null || progressOf(doc) >= 100;
}

export function formatProgressLabel(doc: StoredDocumentWithProgress): string {
  if (isFinished(doc)) return 'Finished';
  const pct = progressOf(doc);
  if (pct < 1 || (doc.high_water_block <= 0 && pct <= 10)) return 'Just started';
  return `${pct}% read`;
}

/** Most recent of opening, reading and importing. Drives "Continue reading". */
export function latestActivityAt(doc: StoredDocumentWithProgress): number {
  return Math.max(doc.last_opened_at ?? 0, doc.progress_updated_at ?? 0, doc.created_at ?? 0);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * "just now", "5 min ago", "3 h ago", "yesterday", "4 d ago", else a short date.
 * Elapsed time, not calendar days, so the wording does not depend on the time zone.
 */
export function formatRelativeTime(ms: number, now: number): string {
  const diff = now - ms;
  if (!Number.isFinite(diff) || diff < MINUTE_MS) return 'just now';
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)} min ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)} h ago`;
  if (diff < 2 * DAY_MS) return 'yesterday';
  if (diff < 7 * DAY_MS) return `${Math.floor(diff / DAY_MS)} d ago`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(
    undefined,
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' }
  );
}
