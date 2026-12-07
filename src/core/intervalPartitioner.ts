import type { TextSpan } from './types';

interface SweepEvent {
  pos: number;
  delta: 1 | -1;
  id: string;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Deterministically partition a block of text into contiguous, non-overlapping TextSpans
 * using a sweep-line algorithm. Handles overlapping, nested, duplicate, and out-of-bounds spans.
 * Concatenating all returned span.text values reconstructs blockText character-for-character.
 */
export function partitionBlockIntervals(
  blockText: string,
  spans: Array<{ id: string; start: number; end: number }>
): TextSpan[] {
  const len = blockText.length;
  if (len === 0) {
    return [];
  }

  const events: SweepEvent[] = [];
  const boundarySet = new Set<number>([0, len]);

  for (const span of spans) {
    if (!Number.isFinite(span.start) || !Number.isFinite(span.end)) {
      continue;
    }
    const start = Math.max(0, Math.min(len, Math.floor(span.start)));
    const end = Math.max(0, Math.min(len, Math.floor(span.end)));
    if (start >= end) {
      continue;
    }
    boundarySet.add(start);
    boundarySet.add(end);
    events.push({ pos: start, delta: 1, id: span.id });
    events.push({ pos: end, delta: -1, id: span.id });
  }

  events.sort((a, b) => a.pos - b.pos);
  const boundaries = Array.from(boundarySet).sort((a, b) => a - b);

  const activeCounts = new Map<string, number>();
  const result: TextSpan[] = [];
  let eventIdx = 0;

  for (let i = 0; i < boundaries.length - 1; i++) {
    const segStart = boundaries[i];
    const segEnd = boundaries[i + 1];

    while (eventIdx < events.length && events[eventIdx].pos <= segStart) {
      const ev = events[eventIdx++];
      const prev = activeCounts.get(ev.id) ?? 0;
      const next = prev + ev.delta;
      if (next <= 0) {
        activeCounts.delete(ev.id);
      } else {
        activeCounts.set(ev.id, next);
      }
    }

    const annotationIds = Array.from(activeCounts.keys()).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );

    const prevSpan = result[result.length - 1];
    if (prevSpan && prevSpan.end === segStart && arraysEqual(prevSpan.annotation_ids, annotationIds)) {
      prevSpan.end = segEnd;
      prevSpan.text = blockText.slice(prevSpan.start, segEnd);
    } else {
      result.push({
        start: segStart,
        end: segEnd,
        text: blockText.slice(segStart, segEnd),
        annotation_ids: annotationIds,
      });
    }
  }

  return result;
}
