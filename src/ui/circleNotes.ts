import { localPassageEnd } from '../core/passage';
import type { VisibleAnnotation } from '../workers/rpcTypes';

/** A note the reader may see now: unsealed, in the chapter, and at or before their position. */
export interface CircleChapterNote {
  blockIndex: number;
  ann: VisibleAnnotation;
}

/** Top-level notes and comments, not replies, reactions or bare highlights. */
export function isTopLevelNote(ann: VisibleAnnotation): boolean {
  if (ann.parent_id) return false;
  return ann.type === 'comment' || ann.type === 'voice' || Boolean(ann.body_text?.trim());
}

/**
 * Circle notes on one chapter that the reader is allowed to see. Anything sealed, or past
 * `highWaterBlock`, is left out, so the list never runs ahead of the reader.
 */
export function circleChapterNotes(
  annotationsByBlock: ReadonlyMap<number, readonly VisibleAnnotation[]>,
  chapterStartBlock: number,
  chapterEndBlock: number,
  highWaterBlock: number,
  isSealed: (ann: VisibleAnnotation) => boolean
): CircleChapterNote[] {
  const out: CircleChapterNote[] = [];
  const blocks = [...annotationsByBlock.keys()].sort((a, b) => a - b);
  for (const blockIndex of blocks) {
    if (blockIndex < chapterStartBlock || blockIndex > chapterEndBlock) continue;
    if (blockIndex > highWaterBlock) continue;
    for (const ann of annotationsByBlock.get(blockIndex) ?? []) {
      // A passage is reached once its last block is.
      if (localPassageEnd(ann).block_index > highWaterBlock) continue;
      if (!isTopLevelNote(ann) || isSealed(ann)) continue;
      out.push({ blockIndex, ann });
    }
  }
  return out;
}

/**
 * The passage with the most visible annotations in the chapter, or null when none has any.
 * Counts every visible, unsealed annotation on a block the reader has reached.
 */
export function mostAnnotatedBlock(
  annotationsByBlock: ReadonlyMap<number, readonly VisibleAnnotation[]>,
  chapterStartBlock: number,
  chapterEndBlock: number,
  highWaterBlock: number,
  isSealed: (ann: VisibleAnnotation) => boolean
): { blockIndex: number; count: number } | null {
  let best: { blockIndex: number; count: number } | null = null;
  for (const [blockIndex, anns] of annotationsByBlock) {
    if (blockIndex < chapterStartBlock || blockIndex > chapterEndBlock) continue;
    if (blockIndex > highWaterBlock) continue;
    const count = anns.filter(
      (ann) => localPassageEnd(ann).block_index <= highWaterBlock && !isSealed(ann)
    ).length;
    if (count === 0) continue;
    if (
      !best ||
      count > best.count ||
      (count === best.count && blockIndex < best.blockIndex)
    ) {
      best = { blockIndex, count };
    }
  }
  return best;
}
