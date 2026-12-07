/**
 * Where the reader is now. Separate from the high-water mark, which only moves forward and
 * exists for the spoiler shield.
 */
import type { CanonicalBlock } from '../core/types';

export interface ReadingPosition {
  chapterIndex: number;
  blockIndex: number;
  /** Start of the visible page or scroll offset, as a 0..1 share of the chapter. */
  chapterRatio: number;
}

const clamp01 = (value: number) => Math.max(0, Math.min(1, value || 0));

/** Share of the whole book read, weighting each chapter by its length in characters. */
export function computeProgressPct(
  blocks: CanonicalBlock[],
  chapterIndex: number,
  chapterFraction: number
): number {
  let before = 0;
  let current = 0;
  let total = 0;
  for (const block of blocks) {
    const weight = Math.max(1, block.text.length);
    total += weight;
    if (block.chapter_index < chapterIndex) before += weight;
    else if (block.chapter_index === chapterIndex) current += weight;
  }
  if (total === 0) return 0;
  return Math.floor(((before + clamp01(chapterFraction) * current) / total) * 100 + 1e-9);
}

/**
 * Restore to the saved spot if it still falls inside the saved block, otherwise to the start
 * of that block (reflow, font change or a mode switch moved it).
 */
export function pickRestorePosition(candidate: number, blockStart: number, blockEnd: number): number {
  return candidate >= blockStart && candidate <= blockEnd ? candidate : blockStart;
}

/** First and last column a block occupies in the paginated track. */
export function blockPageSpan(
  blockRect: { left: number; right: number },
  trackLeft: number,
  stride: number
): [number, number] {
  const first = Math.max(0, Math.floor((blockRect.left - trackLeft + 1) / stride));
  const last = Math.max(first, Math.floor((blockRect.right - trackLeft - 1) / stride));
  return [first, last];
}
