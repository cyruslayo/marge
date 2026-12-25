import { describe, expect, it } from 'vitest';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import {
  formatProgressLabel,
  formatRelativeTime,
  isFinished,
  latestActivityAt,
  progressOf,
} from './libraryProgress';

function doc(overrides: Partial<StoredDocumentWithProgress> = {}): StoredDocumentWithProgress {
  return {
    cts_hash: 'h',
    title: 'T',
    opfs_cts_path: '/docs/h.cts.json',
    total_blocks: 100,
    shingle_signature: [],
    created_at: 1000,
    high_water_block: 0,
    high_water_offset: 0,
    progress_updated_at: 1000,
    author: null,
    language: null,
    cover_asset_id: null,
    progress_pct: null,
    finished_at: null,
    last_opened_at: null,
    ...overrides,
  };
}

describe('progressOf', () => {
  it('prefers the reader percent when one is saved', () => {
    expect(progressOf(doc({ progress_pct: 37, high_water_block: 80 }))).toBe(37);
  });

  it('falls back to the high-water block when no percent is saved', () => {
    expect(progressOf(doc({ high_water_block: 19 }))).toBe(20);
  });

  it('clamps to 0..100 and handles an empty book', () => {
    expect(progressOf(doc({ progress_pct: 140 }))).toBe(100);
    expect(progressOf(doc({ progress_pct: -3 }))).toBe(0);
    expect(progressOf(doc({ total_blocks: 0 }))).toBe(0);
  });
});

describe('formatProgressLabel', () => {
  it('reports Finished once finished_at is set, even at a lower percent', () => {
    expect(formatProgressLabel(doc({ progress_pct: 60, finished_at: 5 }))).toBe('Finished');
    expect(isFinished(doc({ finished_at: 5 }))).toBe(true);
  });

  it('reports Just started for a fresh book and a percent otherwise', () => {
    expect(formatProgressLabel(doc())).toBe('Just started');
    expect(formatProgressLabel(doc({ progress_pct: 0, high_water_block: 5 }))).toBe('Just started');
    expect(formatProgressLabel(doc({ progress_pct: 42, high_water_block: 40 }))).toBe('42% read');
  });
});

describe('latestActivityAt', () => {
  it('takes the most recent of opening, reading and importing', () => {
    expect(latestActivityAt(doc({ created_at: 100, progress_updated_at: 200, last_opened_at: 300 }))).toBe(300);
    expect(latestActivityAt(doc({ created_at: 100, progress_updated_at: 400, last_opened_at: 300 }))).toBe(400);
    expect(latestActivityAt(doc({ created_at: 500, progress_updated_at: 200 }))).toBe(500);
  });
});

describe('formatRelativeTime', () => {
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const ago = (ms: number) => now - ms;

  it('says just now for the last minute, and for times in the future', () => {
    expect(formatRelativeTime(ago(0), now)).toBe('just now');
    expect(formatRelativeTime(ago(30_000), now)).toBe('just now');
    expect(formatRelativeTime(now + 60_000, now)).toBe('just now');
  });

  it('counts minutes, then hours', () => {
    expect(formatRelativeTime(ago(5 * 60_000), now)).toBe('5 min ago');
    expect(formatRelativeTime(ago(59 * 60_000), now)).toBe('59 min ago');
    expect(formatRelativeTime(ago(3 * 3_600_000), now)).toBe('3 h ago');
  });

  it('says yesterday for the day before, then counts days', () => {
    expect(formatRelativeTime(ago(30 * 3_600_000), now)).toBe('yesterday');
    expect(formatRelativeTime(ago(4 * 86_400_000), now)).toBe('4 d ago');
  });

  it('falls back to a short date after a week, with the year only when it differs', () => {
    const sameYear = new Date(2026, 9, 3).getTime();
    expect(formatRelativeTime(sameYear, now)).toBe(
      new Date(sameYear).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    );
    const otherYear = new Date(2025, 0, 15).getTime();
    expect(formatRelativeTime(otherYear, now)).toBe(
      new Date(otherYear).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    );
  });
});
